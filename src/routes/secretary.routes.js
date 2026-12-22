const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../config/database');
const mysqlDb = require('../config/mysql');
const { verifyToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// In-memory fallback store if MySQL is temporarily unavailable
const memoryCheckouts = [];
const memoryIntercom = [];

function normalizeIntercomRow(r) {
  if (!r) return null;
  let presets = [];
  try {
    presets = Array.isArray(r.presets)
      ? r.presets
      : (typeof r.presets === 'string' && r.presets ? JSON.parse(r.presets) : []);
  } catch { presets = []; }
  return {
    id: r.id,
    doctorId: String(r.doctor_id || r.doctorId || ''),
    kind: String(r.kind || 'TASK').toUpperCase() === 'CHAT' ? 'CHAT' : 'TASK',
    senderRole: String(r.sender_role || r.senderRole || 'DOCTOR').toUpperCase(),
    senderName: r.sender_name || r.senderName || '',
    patientName: r.patient_name || r.patientName || '',
    patientPhone: r.patient_phone || r.patientPhone || '',
    appointmentId: r.appointment_id || r.appointmentId || null,
    presets,
    message: r.message || '',
    timing: String(r.timing || 'AFTER').toUpperCase(),
    priority: String(r.priority || 'NORMAL').toUpperCase() === 'URGENT' ? 'URGENT' : 'NORMAL',
    status: String(r.status || 'PENDING').toUpperCase(),
    secretaryNote: r.secretary_note ?? r.secretaryNote ?? '',
    completedBy: r.completed_by || r.completedBy || null,
    createdAt: r.created_at || r.createdAt || new Date().toISOString(),
    completedAt: r.completed_at || r.completedAt || null,
    editedAt: r.edited_at || r.editedAt || null,
    deletedAt: r.deleted_at || r.deletedAt || null,
    isDeleted: Boolean(r.deleted_at || r.deletedAt || String(r.status || '').toUpperCase() === 'DELETED')
  };
}

function normalizeCheckoutRow(r) {
  if (!r) return null;
  let extraActs = [];
  try {
    extraActs = Array.isArray(r.extra_acts)
      ? r.extra_acts
      : (typeof r.extra_acts === 'string' && r.extra_acts ? JSON.parse(r.extra_acts) : (Array.isArray(r.extraActs) ? r.extraActs : []));
  } catch { extraActs = []; }
  return {
    id: r.id,
    doctorId: r.doctor_id || r.doctorId,
    appointmentId: r.appointment_id || r.appointmentId || null,
    patientName: r.patient_name || r.patientName || 'Patient',
    patientPhone: r.patient_phone || r.patientPhone || '',
    acte: r.acte || 'Consultation',
    baseFee: Number(r.base_fee ?? r.baseFee ?? 0),
    extraActs,
    total: Number(r.total ?? 0),
    cnam: Boolean(r.cnam),
    partCnam: Number(r.part_cnam ?? r.partCnam ?? 0),
    partPatient: Number(r.part_patient ?? r.partPatient ?? r.total ?? 0),
    isFreeControl: Boolean(r.is_free_control ?? r.isFreeControl),
    noteForSecretary: r.note_for_secretary ?? r.noteForSecretary ?? '',
    status: String(r.status || 'PENDING').toUpperCase(),
    paymentMode: r.payment_mode || r.paymentMode || null,
    amountPaid: r.amount_paid !== undefined && r.amount_paid !== null ? Number(r.amount_paid) : Number(r.amountPaid ?? 0),
    remainingAmount: r.remaining_amount !== undefined && r.remaining_amount !== null ? Number(r.remaining_amount) : Number(r.remainingAmount ?? 0),
    paymentDueDate: r.payment_due_date ? (r.payment_due_date instanceof Date ? r.payment_due_date.toISOString().split('T')[0] : String(r.payment_due_date).slice(0, 10)) : (r.paymentDueDate || null),
    createdBy: r.created_by || r.createdBy || '',
    collectedBy: r.collected_by || r.collectedBy || null,
    createdAt: r.created_at || r.createdAt || new Date().toISOString(),
    collectedAt: r.collected_at || r.collectedAt || null
  };
}

const DEFAULT_SECRETARY_PERMISSIONS = {
  agenda: true,
  retard: true,
  caisse: true,
  whatsapp: true,
  cabinet: false
};

function sanitizePermissions(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  return {
    agenda: true, // Always allowed for front-desk operations
    retard: src.retard !== undefined ? Boolean(src.retard) : true,
    caisse: src.caisse !== undefined ? Boolean(src.caisse) : true,
    whatsapp: src.whatsapp !== undefined ? Boolean(src.whatsapp) : true,
    cabinet: src.cabinet !== undefined ? Boolean(src.cabinet) : false
  };
}

function resolveDoctorScope(req) {
  const role = String(req.user?.role || '').toUpperCase();
  const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
  const queryDocId = req.query?.doctorId || req.body?.doctorId || null;
  if (isAdmin) return queryDocId || req.user?.doctorId || null;
  return req.user?.doctorId || req.user?.doctor_id || null;
}

function toSafeSecretary(u) {
  return {
    uuid: u.uuid,
    id: u.uuid,
    name: u.name || 'Secrétaire',
    email: u.email,
    phone: u.phone || '',
    role: 'SECRETAIRE',
    doctorId: u.doctorId || u.doctor_id || null,
    accountStatus: String(u.accountStatus || u.account_status || 'ACTIVE').toUpperCase(),
    secretaryPermissions: sanitizePermissions(u.secretaryPermissions || u.secretary_permissions),
    createdAt: u.createdAt || u.created_at || null
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// DOCTOR -> SECRETARY LIVE CHECKOUT HANDOFF ("À Encaisser")
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/secretary/checkouts - List pending (or all recent) checkouts for this cabinet
router.get(
  '/checkouts',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant cabinet introuvable.' });
      }
      const statusFilter = String(req.query?.status || 'PENDING').toUpperCase();

      if (mysqlDb.isMysqlConnected()) {
        const sql = statusFilter === 'ALL'
          ? 'SELECT * FROM checkout_handoffs WHERE doctor_id = ? ORDER BY created_at DESC LIMIT 50'
          : 'SELECT * FROM checkout_handoffs WHERE doctor_id = ? AND status = ? ORDER BY created_at DESC LIMIT 50';
        const params = statusFilter === 'ALL' ? [String(doctorId)] : [String(doctorId), statusFilter];
        const result = await mysqlDb.query(sql, params);
        const rows = (result.rows || []).map(normalizeCheckoutRow);
        return res.json({ success: true, count: rows.length, data: rows });
      }

      const rows = memoryCheckouts
        .filter((c) => String(c.doctorId) === String(doctorId) && (statusFilter === 'ALL' || c.status === statusFilter))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      return res.json({ success: true, count: rows.length, data: rows });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur chargement encaissements: ' + err.message });
    }
  }
);

// POST /api/secretary/checkouts - Doctor sends a patient's fee & admin note to the secretary's desk
router.post(
  '/checkouts',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant médecin introuvable.' });
      }
      const b = req.body || {};
      const patientName = String(b.patientName || b.patient || '').trim() || 'Patient';
      const rawTotal = Number(b.total ?? b.baseFee ?? 0);
      const rawBaseFee = Number(b.baseFee ?? rawTotal);
      if (!Number.isFinite(rawTotal) || rawTotal < 0 || rawTotal > 100000 || !Number.isFinite(rawBaseFee) || rawBaseFee < 0 || rawBaseFee > 100000) {
        return res.status(400).json({
          success: false,
          message: 'Montant invalide : le montant maximum autorisé est de 100 000 TND.'
        });
      }
      const total = Math.round(rawTotal * 100) / 100;
      const baseFee = Math.round(rawBaseFee * 100) / 100;
      const cnam = Boolean(b.cnam) && total > 0;
      const partCnam = cnam ? Math.min(total, Math.max(0, Number(b.partCnam ?? 0) || 0)) : 0;
      // En Tunisie, le patient règle 100% du total au cabinet puis se fait rembourser par la CNAM
      const partPatient = total;
      const extraActs = Array.isArray(b.extraActs) ? b.extraActs : [];
      const item = {
        id: `chk-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        doctorId: String(doctorId),
        appointmentId: b.appointmentId ? String(b.appointmentId) : null,
        patientName,
        patientPhone: String(b.patientPhone || b.telephone || '').trim(),
        acte: String(b.acte || 'Consultation').trim(),
        baseFee,
        extraActs,
        total,
        cnam,
        partCnam,
        partPatient,
        isFreeControl: Boolean(b.isFreeControl),
        noteForSecretary: String(b.noteForSecretary || b.notes || '').trim(),
        status: 'PENDING',
        paymentMode: null,
        createdBy: String(b.createdBy || req.user?.name || 'Médecin').trim(),
        collectedBy: null,
        createdAt: new Date().toISOString(),
        collectedAt: null
      };

      if (mysqlDb.isMysqlConnected()) {
        await mysqlDb.query(
          `INSERT INTO checkout_handoffs
            (id, doctor_id, appointment_id, patient_name, patient_phone, acte, base_fee, extra_acts, total, cnam, part_cnam, part_patient, is_free_control, note_for_secretary, status, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
          [
            item.id,
            item.doctorId,
            item.appointmentId,
            item.patientName,
            item.patientPhone,
            item.acte,
            item.baseFee,
            JSON.stringify(item.extraActs),
            item.total,
            item.cnam ? 1 : 0,
            item.partCnam,
            item.partPatient,
            item.isFreeControl ? 1 : 0,
            item.noteForSecretary,
            item.createdBy,
            mysqlDb.toMySqlDate(item.createdAt)
          ]
        );
      } else {
        memoryCheckouts.unshift(item);
      }

      const io = req.app.get('io');
      if (io) {
        io.to(`doctor:${item.doctorId}`).emit('checkout:created', item);
        io.emit('checkout:created', item);
      }

      res.status(201).json({
        success: true,
        message: `Montant (${item.total} TND) envoyé au secrétariat pour ${item.patientName}.`,
        data: item
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur envoi au secrétariat: ' + err.message });
    }
  }
);

// PATCH /api/secretary/checkouts/:id/collect - Secretary collects payment & logs it as PAID
router.patch(
  '/checkouts/:id/collect',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const id = req.params.id;
      const paymentMode = String(req.body?.paymentMode || req.body?.mode || 'Espèces').trim();
      const dbUser = req.user?.uuid ? db.findOne('users', (u) => u.uuid === req.user.uuid) : null;
      const collectedBy = String(dbUser?.name || req.user?.name || req.body?.collectedBy || 'Secrétariat').trim();
      const collectedAt = new Date().toISOString();

      // Optional nursing/desk acts added by the secretary (e.g. Pansement / Fasma, Injection / Seringue)
      // Anti-fraud: doctor's baseFee & doctor's extraActs are NEVER reduced or modified — only appended.
      const rawSecActs = Array.isArray(req.body?.secretaryActs) ? req.body.secretaryActs : [];
      const cleanSecActs = rawSecActs
        .map((a) => ({
          label: String(a?.label || '').trim(),
          price: Math.max(0, Number(a?.price) || 0),
          addedBySecretary: true
        }))
        .filter((a) => a.label.length > 0);
      const secActsSum = cleanSecActs.reduce((sum, a) => sum + a.price, 0);

      const rawAmountPaid = req.body?.amountPaid;
      const paymentDueDate = req.body?.paymentDueDate || req.body?.dueDate || null;
      const paymentNote = String(req.body?.paymentNote || req.body?.note || '').trim();
      const collectorRole = String(req.user?.role || 'SECRETARY').toUpperCase();

      const applySecretaryAdditions = (target) => {
        const existingActs = Array.isArray(target.extraActs) ? target.extraActs : [];
        const mergedActs = cleanSecActs.length > 0 ? [...existingActs, ...cleanSecActs] : existingActs;
        const baseTotal = Number(target.total || 0);
        const finalTotal = Math.round((baseTotal + secActsSum) * 100) / 100;
        const secLabels = cleanSecActs.map((a) => a.label);
        const finalActe = secLabels.length > 0
          ? `${target.acte || 'Consultation'} + ${secLabels.join(' + ')}`
          : (target.acte || 'Consultation');

        let resolvedPaid = finalTotal;
        if (paymentMode === 'Impayé') {
          resolvedPaid = 0;
        } else if (rawAmountPaid !== undefined && rawAmountPaid !== null && rawAmountPaid !== '') {
          const parsed = Number(rawAmountPaid);
          if (Number.isFinite(parsed)) {
            resolvedPaid = Math.max(0, Math.min(finalTotal, Math.round(parsed * 100) / 100));
          }
        }
        const resolvedRemaining = Math.max(0, Math.round((finalTotal - resolvedPaid) * 100) / 100);
        let resolvedPaymentStatus = 'PAID';
        if (finalTotal > 0 && resolvedPaid <= 0) {
          resolvedPaymentStatus = 'UNPAID';
        } else if (resolvedRemaining > 0 && resolvedPaid > 0) {
          resolvedPaymentStatus = 'PARTIAL';
        }

        target.extraActs = mergedActs;
        target.acte = finalActe;
        target.total = finalTotal;
        target.partPatient = finalTotal;
        target.amountPaid = resolvedPaid;
        target.remainingAmount = resolvedRemaining;
        target.paymentStatus = resolvedPaymentStatus;
        target.paymentDueDate = resolvedRemaining > 0 && paymentDueDate ? String(paymentDueDate).slice(0, 10) : null;
        target.status = 'PAID';
        target.paymentMode = resolvedPaymentStatus === 'UNPAID' ? 'Impayé' : paymentMode;
        target.collectedBy = collectedBy;
        target.collectedAt = collectedAt;
      };

      let item = null;
      if (mysqlDb.isMysqlConnected()) {
        const found = await mysqlDb.query('SELECT * FROM checkout_handoffs WHERE id = ? LIMIT 1', [id]);
        if (!found.rows || found.rows.length === 0) {
          return res.status(404).json({ success: false, message: 'Demande d\'encaissement introuvable.' });
        }
        item = normalizeCheckoutRow(found.rows[0]);
        const role = String(req.user?.role || '').toUpperCase();
        const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
        if (!isAdmin && String(item.doctorId) !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à cet encaissement.' });
        }
        applySecretaryAdditions(item);
        await mysqlDb.query(
          `UPDATE checkout_handoffs
             SET status = 'PAID', payment_mode = ?, collected_by = ?, collected_at = ?,
                 acte = ?, extra_acts = ?, total = ?, part_patient = ?,
                 amount_paid = ?, remaining_amount = ?, payment_due_date = ?
           WHERE id = ?`,
          [
            item.paymentMode,
            collectedBy,
            mysqlDb.toMySqlDate(collectedAt),
            item.acte,
            JSON.stringify(item.extraActs),
            item.total,
            item.partPatient,
            item.amountPaid,
            item.remainingAmount,
            item.paymentDueDate || null,
            id
          ]
        );
      } else {
        const idx = memoryCheckouts.findIndex((c) => c.id === id);
        if (idx === -1) {
          return res.status(404).json({ success: false, message: 'Demande d\'encaissement introuvable.' });
        }
        item = memoryCheckouts[idx];
        applySecretaryAdditions(item);
      }

      // Record an auditable installment row in `appointment_payments` whenever actual cash/card/check > 0 is collected
      const paymentRecordId = `pay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const installmentRow = item.amountPaid > 0 ? {
        id: paymentRecordId,
        appointmentId: item.appointmentId || item.id,
        doctorId: item.doctorId,
        patientId: null,
        patientName: item.patientName || 'Patient',
        amount: item.amountPaid,
        paymentMode: item.paymentMode || paymentMode,
        receivedById: req.user?.uuid || null,
        receivedByName: collectedBy,
        receivedByRole: collectorRole,
        note: paymentNote || (item.paymentStatus === 'PARTIAL' ? `Acompte (${item.amountPaid}/${item.total} TND)` : 'Règlement intégral'),
        createdAt: collectedAt
      } : null;

      if (installmentRow) {
        try {
          db.insert('appointmentPayments', installmentRow);
        } catch (e) {
          console.warn('[Checkout] appointmentPayments insert note:', e.message);
        }
      }

      // Also sync the linked appointment with PAID / PARTIAL / UNPAID status & installment history
      if (item.appointmentId) {
        try {
          const existingApt = db.findOne('appointments', (a) => String(a.id) === String(item.appointmentId));
          const prevHistory = Array.isArray(existingApt?.paymentHistory) ? existingApt.paymentHistory : [];
          const nextHistory = installmentRow ? [...prevHistory, installmentRow] : prevHistory;
          const statusLabel = item.paymentStatus === 'UNPAID'
            ? 'Terminée (Impayé)'
            : item.paymentStatus === 'PARTIAL'
              ? `Paiement Partiel (${item.amountPaid}/${item.total} TND)`
              : 'Terminée & Réglée';
          db.update('appointments', (a) => String(a.id) === String(item.appointmentId), {
            paid: item.paymentStatus === 'PAID',
            paymentStatus: item.paymentStatus,
            amountPaid: item.amountPaid,
            remainingAmount: item.remainingAmount,
            paymentDueDate: item.paymentDueDate || null,
            paymentHistory: nextHistory,
            mode: item.paymentMode,
            acte: item.acte,
            extraActs: item.extraActs,
            total: item.total,
            partPatient: item.total,
            fee: `${item.total} TND`,
            statut: statusLabel,
            collectedBy,
            validatedBy: collectedBy,
            collectedAt
          });
        } catch {}
      }

      item.paymentHistory = installmentRow ? [installmentRow] : [];

      const io = req.app.get('io');
      if (io) {
        io.to(`doctor:${item.doctorId}`).emit('checkout:paid', item);
        io.emit('checkout:paid', item);
        if (item.appointmentId) {
          io.to(`doctor:${item.doctorId}`).emit('appointment:updated', {
            id: item.appointmentId,
            updates: {
              paymentStatus: item.paymentStatus,
              amountPaid: item.amountPaid,
              remainingAmount: item.remainingAmount
            }
          });
        }
      }

      const confirmMsg = item.paymentStatus === 'PARTIAL'
        ? `Acompte encaissé (${item.amountPaid} / ${item.total} TND • Reste ${item.remainingAmount} TND).`
        : item.paymentStatus === 'UNPAID'
          ? `Enregistré comme impayé (${item.total} TND).`
          : `Encaissement confirmé (${item.total} TND • ${item.paymentMode}).`;

      res.json({
        success: true,
        message: confirmMsg,
        data: item
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur encaissement: ' + err.message });
    }
  }
);

// DELETE /api/secretary/checkouts/:id - Dismiss / cancel a pending checkout handoff
router.delete(
  '/checkouts/:id',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const id = req.params.id;
      let targetDocId = doctorId;

      if (mysqlDb.isMysqlConnected()) {
        const found = await mysqlDb.query('SELECT doctor_id FROM checkout_handoffs WHERE id = ? LIMIT 1', [id]);
        if (found.rows && found.rows.length > 0) {
          targetDocId = found.rows[0].doctor_id;
          await mysqlDb.query('DELETE FROM checkout_handoffs WHERE id = ?', [id]);
        }
      } else {
        const idx = memoryCheckouts.findIndex((c) => c.id === id);
        if (idx >= 0) {
          targetDocId = memoryCheckouts[idx].doctorId;
          memoryCheckouts.splice(idx, 1);
        }
      }

      const io = req.app.get('io');
      if (io) {
        const payload = { id, doctorId: targetDocId };
        if (targetDocId) io.to(`doctor:${targetDocId}`).emit('checkout:cancelled', payload);
        io.emit('checkout:cancelled', payload);
      }

      res.json({ success: true, message: 'Demande d\'encaissement retirée.' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// CABINET INTERCOM & NURSING TASKS (Doctor <-> Secretary / Nurse real-time)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/secretary/intercom - List nursing tasks & intercom chat scoped strictly to doctorId
router.get(
  '/intercom',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant cabinet introuvable.' });
      }

      if (mysqlDb.isMysqlConnected()) {
        const result = await mysqlDb.query(
          'SELECT * FROM cabinet_intercom WHERE doctor_id = ? ORDER BY created_at DESC LIMIT 80',
          [String(doctorId)]
        );
        const rows = (result.rows || []).map(normalizeIntercomRow);
        return res.json({ success: true, count: rows.length, data: rows });
      }

      const rows = memoryIntercom
        .filter((x) => String(x.doctorId) === String(doctorId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, 80);
      return res.json({ success: true, count: rows.length, data: rows });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur chargement intercom cabinet: ' + err.message });
    }
  }
);

// POST /api/secretary/intercom - Send a nursing task (TASK) or intercom message (CHAT)
router.post(
  '/intercom',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant cabinet introuvable.' });
      }
      const b = req.body || {};
      const userRole = String(req.user?.role || '').toUpperCase();
      const senderRole = (userRole === 'SECRETAIRE' || userRole === 'SECRETARY') ? 'SECRETAIRE' : 'DOCTOR';
      const kind = String(b.kind || 'TASK').toUpperCase() === 'CHAT' ? 'CHAT' : 'TASK';
      const presets = Array.isArray(b.presets)
        ? b.presets.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 12)
        : [];
      const message = String(b.message || '').trim().slice(0, 1500);

      if (kind === 'TASK' && presets.length === 0 && !message) {
        return res.status(400).json({ success: false, message: 'Sélectionnez au moins un soin ou saisissez une consigne.' });
      }
      if (kind === 'CHAT' && !message) {
        return res.status(400).json({ success: false, message: 'Le message ne peut pas être vide.' });
      }

      const item = {
        id: `ic-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        doctorId: String(doctorId),
        kind,
        senderRole,
        senderName: String(req.user?.name || (senderRole === 'SECRETAIRE' ? 'Secrétariat' : 'Médecin')).trim(),
        patientName: String(b.patientName || '').trim().slice(0, 180),
        patientPhone: String(b.patientPhone || '').trim().slice(0, 60),
        appointmentId: b.appointmentId ? String(b.appointmentId).slice(0, 120) : null,
        presets,
        message,
        timing: ['BEFORE', 'DURING', 'AFTER'].includes(String(b.timing || '').toUpperCase())
          ? String(b.timing).toUpperCase()
          : 'AFTER',
        priority: String(b.priority || '').toUpperCase() === 'URGENT' ? 'URGENT' : 'NORMAL',
        status: kind === 'CHAT' ? 'SENT' : 'PENDING',
        secretaryNote: '',
        completedBy: null,
        createdAt: new Date().toISOString(),
        completedAt: null
      };

      if (mysqlDb.isMysqlConnected()) {
        await mysqlDb.query(
          `INSERT INTO cabinet_intercom
            (id, doctor_id, kind, sender_role, sender_name, patient_name, patient_phone, appointment_id, presets, message, timing, priority, status, secretary_note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`,
          [
            item.id,
            item.doctorId,
            item.kind,
            item.senderRole,
            item.senderName,
            item.patientName || null,
            item.patientPhone || null,
            item.appointmentId,
            JSON.stringify(item.presets),
            item.message,
            item.timing,
            item.priority,
            item.status,
            mysqlDb.toMySqlDate(item.createdAt)
          ]
        );
      } else {
        memoryIntercom.unshift(item);
        if (memoryIntercom.length > 200) memoryIntercom.length = 200;
      }

      const io = req.app.get('io');
      if (io) {
        io.to(`doctor:${item.doctorId}`).emit('intercom:created', item);
      }

      res.status(201).json({ success: true, data: item });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur envoi intercom: ' + err.message });
    }
  }
);

// PATCH /api/secretary/intercom/:id/status - Mark task IN_PROGRESS / DONE with optional vitals/reply note
router.patch(
  '/intercom/:id/status',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const id = req.params.id;
      const nextStatus = ['PENDING', 'IN_PROGRESS', 'DONE', 'READ'].includes(String(req.body?.status || '').toUpperCase())
        ? String(req.body.status).toUpperCase()
        : 'DONE';
      const secretaryNote = req.body?.secretaryNote !== undefined
        ? String(req.body.secretaryNote || '').trim().slice(0, 800)
        : undefined;
      const completedBy = String(req.user?.name || 'Secrétariat').trim();
      const completedAt = nextStatus === 'DONE' ? new Date().toISOString() : null;

      let item = null;
      if (mysqlDb.isMysqlConnected()) {
        const found = await mysqlDb.query('SELECT * FROM cabinet_intercom WHERE id = ? LIMIT 1', [id]);
        if (!found.rows || found.rows.length === 0) {
          return res.status(404).json({ success: false, message: 'Élément introuvable.' });
        }
        item = normalizeIntercomRow(found.rows[0]);
        const role = String(req.user?.role || '').toUpperCase();
        const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
        if (!isAdmin && String(item.doctorId) !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à ce cabinet.' });
        }
        item.status = nextStatus;
        if (secretaryNote !== undefined) item.secretaryNote = secretaryNote;
        item.completedBy = nextStatus === 'DONE' ? completedBy : null;
        item.completedAt = completedAt;

        await mysqlDb.query(
          `UPDATE cabinet_intercom
             SET status = ?, secretary_note = ?, completed_by = ?, completed_at = ?
           WHERE id = ?`,
          [
            item.status,
            item.secretaryNote || '',
            item.completedBy,
            completedAt ? mysqlDb.toMySqlDate(completedAt) : null,
            id
          ]
        );
      } else {
        item = memoryIntercom.find((x) => x.id === id) || null;
        if (!item) {
          return res.status(404).json({ success: false, message: 'Élément introuvable.' });
        }
        const role = String(req.user?.role || '').toUpperCase();
        const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
        if (!isAdmin && String(item.doctorId) !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à ce cabinet.' });
        }
        item.status = nextStatus;
        if (secretaryNote !== undefined) item.secretaryNote = secretaryNote;
        item.completedBy = nextStatus === 'DONE' ? completedBy : null;
        item.completedAt = completedAt;
      }

      const io = req.app.get('io');
      if (io) {
        io.to(`doctor:${item.doctorId}`).emit('intercom:updated', item);
      }

      res.json({ success: true, data: item });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur mise à jour tâche: ' + err.message });
    }
  }
);

// PATCH /api/secretary/intercom/:id - Edit own CHAT message (Messenger-style inline edit)
router.patch(
  '/intercom/:id',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const id = req.params.id;
      const userRole = String(req.user?.role || '').toUpperCase();
      const callerSenderRole = (userRole === 'SECRETAIRE' || userRole === 'SECRETARY') ? 'SECRETAIRE' : 'DOCTOR';
      const newMessage = String(req.body?.message || '').trim().slice(0, 1500);

      if (!newMessage) {
        return res.status(400).json({ success: false, message: 'Le message ne peut pas être vide.' });
      }

      const editedAt = new Date().toISOString();
      let item = null;

      if (mysqlDb.isMysqlConnected()) {
        const found = await mysqlDb.query('SELECT * FROM cabinet_intercom WHERE id = ? LIMIT 1', [id]);
        if (!found.rows || found.rows.length === 0) {
          return res.status(404).json({ success: false, message: 'Message introuvable.' });
        }
        item = normalizeIntercomRow(found.rows[0]);
        if (String(item.doctorId) !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à ce cabinet.' });
        }
        if (item.kind !== 'CHAT') {
          return res.status(400).json({ success: false, message: 'Seuls les messages de chat peuvent être modifiés.' });
        }
        if (item.isDeleted) {
          return res.status(400).json({ success: false, message: 'Impossible de modifier un message supprimé.' });
        }
        if (item.senderRole !== callerSenderRole) {
          return res.status(403).json({ success: false, message: 'Vous ne pouvez modifier que vos propres messages.' });
        }

        item.message = newMessage;
        item.editedAt = editedAt;

        await mysqlDb.query(
          'UPDATE cabinet_intercom SET message = ?, edited_at = ? WHERE id = ?',
          [newMessage, mysqlDb.toMySqlDate(editedAt), id]
        );
      } else {
        item = memoryIntercom.find((x) => x.id === id) || null;
        if (!item) {
          return res.status(404).json({ success: false, message: 'Message introuvable.' });
        }
        if (String(item.doctorId) !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à ce cabinet.' });
        }
        if (item.kind !== 'CHAT') {
          return res.status(400).json({ success: false, message: 'Seuls les messages de chat peuvent être modifiés.' });
        }
        if (item.isDeleted) {
          return res.status(400).json({ success: false, message: 'Impossible de modifier un message supprimé.' });
        }
        if (item.senderRole !== callerSenderRole) {
          return res.status(403).json({ success: false, message: 'Vous ne pouvez modifier que vos propres messages.' });
        }
        item.message = newMessage;
        item.editedAt = editedAt;
      }

      const io = req.app.get('io');
      if (io) {
        io.to(`doctor:${item.doctorId}`).emit('intercom:updated', item);
      }

      res.json({ success: true, data: item });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur modification message: ' + err.message });
    }
  }
);

// DELETE /api/secretary/intercom/:id - Soft-delete own CHAT message (italic placeholder) or hard-delete TASK
router.delete(
  '/intercom/:id',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const id = req.params.id;
      const role = String(req.user?.role || '').toUpperCase();
      const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
      const callerSenderRole = (role === 'SECRETAIRE' || role === 'SECRETARY') ? 'SECRETAIRE' : 'DOCTOR';
      let targetDocId = doctorId;
      let softDeletedChat = null;

      if (mysqlDb.isMysqlConnected()) {
        const found = await mysqlDb.query('SELECT * FROM cabinet_intercom WHERE id = ? LIMIT 1', [id]);
        if (!found.rows || found.rows.length === 0) {
          return res.status(404).json({ success: false, message: 'Élément introuvable.' });
        }
        const existing = normalizeIntercomRow(found.rows[0]);
        targetDocId = String(existing.doctorId);
        if (!isAdmin && targetDocId !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à ce cabinet.' });
        }

        if (existing.kind === 'CHAT') {
          if (existing.senderRole !== callerSenderRole) {
            return res.status(403).json({ success: false, message: 'Vous ne pouvez supprimer que vos propres messages.' });
          }
          const deletedAt = new Date().toISOString();
          await mysqlDb.query(
            `UPDATE cabinet_intercom SET status = 'DELETED', message = '', deleted_at = ? WHERE id = ?`,
            [mysqlDb.toMySqlDate(deletedAt), id]
          );
          softDeletedChat = {
            ...existing,
            status: 'DELETED',
            message: '',
            deletedAt,
            isDeleted: true
          };
        } else {
          await mysqlDb.query('DELETE FROM cabinet_intercom WHERE id = ?', [id]);
        }
      } else {
        const idx = memoryIntercom.findIndex((x) => x.id === id);
        if (idx < 0) {
          return res.status(404).json({ success: false, message: 'Élément introuvable.' });
        }
        const existing = memoryIntercom[idx];
        targetDocId = String(existing.doctorId);
        if (!isAdmin && targetDocId !== String(doctorId)) {
          return res.status(403).json({ success: false, message: 'Accès refusé à ce cabinet.' });
        }
        if (existing.kind === 'CHAT') {
          if (existing.senderRole !== callerSenderRole) {
            return res.status(403).json({ success: false, message: 'Vous ne pouvez supprimer que vos propres messages.' });
          }
          const deletedAt = new Date().toISOString();
          existing.status = 'DELETED';
          existing.message = '';
          existing.deletedAt = deletedAt;
          existing.isDeleted = true;
          softDeletedChat = existing;
        } else {
          memoryIntercom.splice(idx, 1);
        }
      }

      const io = req.app.get('io');
      if (io && targetDocId) {
        if (softDeletedChat) {
          io.to(`doctor:${targetDocId}`).emit('intercom:updated', softDeletedChat);
        } else {
          io.to(`doctor:${targetDocId}`).emit('intercom:deleted', { id, doctorId: targetDocId });
        }
      }

      if (softDeletedChat) {
        return res.json({ success: true, message: 'Message supprimé.', data: softDeletedChat });
      }
      res.json({ success: true, message: 'Élément supprimé.' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// GET /api/secretary - List secretaries belonging strictly to the authenticated doctor's cabinet
router.get(
  '/',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant médecin introuvable.' });
      }
      const list = db.filter('users', (u) => {
        const r = String(u.role || '').toUpperCase();
        const uDocId = u.doctorId || u.doctor_id;
        return (r === 'SECRETAIRE' || r === 'SECRETARY') && String(uDocId) === String(doctorId);
      });
      res.json({
        success: true,
        count: list.length,
        data: list.map(toSafeSecretary)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// POST /api/secretary - Doctor creates a dedicated secretary account for their cabinet
router.post(
  '/',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant médecin introuvable.' });
      }

      const name = String(req.body?.name || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const phone = String(req.body?.phone || '').trim();
      const password = String(req.body?.password || '');

      if (name.length < 2) {
        return res.status(400).json({ success: false, message: 'Le nom complet de la secrétaire est obligatoire.' });
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Adresse email invalide.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, message: 'Le mot de passe doit contenir au moins 6 caractères.' });
      }

      const existing = db.findOne('users', (u) => String(u.email || '').toLowerCase() === email);
      if (existing) {
        return res.status(409).json({ success: false, message: 'Cet email est déjà utilisé par un autre compte Maw3idi.' });
      }

      const existingCount = db.filter('users', (u) => {
        const r = String(u.role || '').toUpperCase();
        return (r === 'SECRETAIRE' || r === 'SECRETARY') && String(u.doctorId || u.doctor_id) === String(doctorId);
      }).length;
      if (existingCount >= 5) {
        return res.status(400).json({ success: false, message: 'Limite atteinte : vous pouvez créer jusqu\'à 5 comptes secrétariat par cabinet.' });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const permissions = sanitizePermissions(req.body?.permissions || DEFAULT_SECRETARY_PERMISSIONS);
      const newSec = {
        uuid: `usr-sec-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        email,
        passwordHash,
        name,
        phone,
        role: 'SECRETAIRE',
        doctorId,
        accountStatus: 'ACTIVE',
        secretaryPermissions: permissions,
        createdAt: new Date().toISOString()
      };

      db.insert('users', newSec);
      return res.status(201).json({
        success: true,
        message: `Compte secrétariat créé avec succès pour ${name}.`,
        data: toSafeSecretary(newSec)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur création secrétaire: ' + err.message });
    }
  }
);

// PATCH /api/secretary/:uuid - Update secretary permissions, status (ACTIVE/SUSPENDED), info, or password
router.patch(
  '/:uuid',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const targetUuid = req.params.uuid;
      const existing = db.findOne('users', (u) => u.uuid === targetUuid || u.id === targetUuid);

      if (!existing) {
        return res.status(404).json({ success: false, message: 'Compte secrétariat introuvable.' });
      }

      const role = String(req.user?.role || '').toUpperCase();
      const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
      if (!isAdmin && String(existing.doctorId || existing.doctor_id) !== String(doctorId)) {
        return res.status(403).json({ success: false, message: 'Accès refusé : ce compte n\'appartient pas à votre cabinet.' });
      }

      const updates = {};
      if (req.body?.name && String(req.body.name).trim().length >= 2) {
        updates.name = String(req.body.name).trim();
      }
      if (req.body?.phone !== undefined) {
        updates.phone = String(req.body.phone || '').trim();
      }
      if (req.body?.permissions && typeof req.body.permissions === 'object') {
        updates.secretaryPermissions = sanitizePermissions(req.body.permissions);
      }
      if (req.body?.accountStatus) {
        const st = String(req.body.accountStatus).toUpperCase();
        if (st === 'ACTIVE' || st === 'SUSPENDED') {
          updates.accountStatus = st;
        }
      }
      if (req.body?.password) {
        const pwd = String(req.body.password);
        if (pwd.length < 6) {
          return res.status(400).json({ success: false, message: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
        }
        updates.passwordHash = await bcrypt.hash(pwd, 10);
      }

      db.update('users', (u) => u.uuid === existing.uuid, updates);
      const updated = db.findOne('users', (u) => u.uuid === existing.uuid);
      const safeUpdated = toSafeSecretary(updated);

      // Push real-time permission/status update to the secretary's live session (no page refresh needed)
      const io = req.app.get('io');
      if (io && safeUpdated) {
        const payload = {
          doctorId: safeUpdated.doctorId || doctorId,
          secretaryUuid: safeUpdated.uuid,
          secretaryEmail: safeUpdated.email,
          name: safeUpdated.name,
          accountStatus: safeUpdated.accountStatus,
          permissions: safeUpdated.permissions,
          updatedAt: new Date().toISOString()
        };
        if (payload.doctorId) {
          io.to(`doctor:${payload.doctorId}`).emit('secretary:updated', payload);
        }
        io.emit('secretary:updated', payload);
      }

      res.json({
        success: true,
        message: 'Compte secrétariat mis à jour avec succès.',
        data: safeUpdated
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur mise à jour secrétaire: ' + err.message });
    }
  }
);

// DELETE /api/secretary/:uuid - Permanently delete secretary account
router.delete(
  '/:uuid',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const targetUuid = req.params.uuid;
      const existing = db.findOne('users', (u) => u.uuid === targetUuid || u.id === targetUuid);

      if (!existing) {
        return res.status(404).json({ success: false, message: 'Compte secrétariat introuvable.' });
      }

      const role = String(req.user?.role || '').toUpperCase();
      const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
      if (!isAdmin && String(existing.doctorId || existing.doctor_id) !== String(doctorId)) {
        return res.status(403).json({ success: false, message: 'Accès refusé : ce compte n\'appartient pas à votre cabinet.' });
      }

      db.remove('users', (u) => u.uuid === existing.uuid);

      // Immediately revoke the secretary's active browser session if logged in
      const io = req.app.get('io');
      if (io) {
        const targetDoctorId = existing.doctorId || existing.doctor_id || doctorId;
        const payload = {
          doctorId: targetDoctorId,
          secretaryUuid: existing.uuid,
          secretaryEmail: existing.email,
          deletedAt: new Date().toISOString()
        };
        if (targetDoctorId) {
          io.to(`doctor:${targetDoctorId}`).emit('secretary:deleted', payload);
        }
        io.emit('secretary:deleted', payload);
      }

      res.json({
        success: true,
        message: `Compte secrétariat de ${existing.name} supprimé définitivement.`
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur suppression secrétaire: ' + err.message });
    }
  }
);

module.exports = router;
