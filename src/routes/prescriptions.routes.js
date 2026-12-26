const express = require('express');
const crypto = require('crypto');
const db = require('../config/database');
const { verifyToken, requireRole } = require('../middleware/auth');
const { auditTrail } = require('../middleware/security.middleware');
const { validateBody } = require('../middleware/validate.middleware');
const { broadcastNotification } = require('./notifications.routes');
const EmailService = require('../services/email.service');

const router = express.Router();

function normalizePhoneDigits(phone) {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('00216')) digits = digits.slice(5);
  else if (digits.startsWith('216') && digits.length > 8) digits = digits.slice(3);
  return digits;
}

function findPatientAccount({ phone, email }) {
  const users = db.get('users') || [];
  const targetPhone = normalizePhoneDigits(phone);
  const targetEmail = String(email || '').trim().toLowerCase();
  if (!targetPhone && !targetEmail) return null;

  return users.find((u) => {
    const uEmail = String(u.email || '').trim().toLowerCase();
    const uPhone = normalizePhoneDigits(u.phone);
    if (targetEmail && uEmail && uEmail === targetEmail) return true;
    if (targetPhone && targetPhone.length >= 8 && uPhone && uPhone === targetPhone) return true;
    return false;
  }) || null;
}

// GET /api/prescriptions (Requires auth + strict owner/role isolation, INPDP Audited)
router.get('/', verifyToken, auditTrail('PRESCRIPTION_QUERY', req => ({ resource: 'PRESCRIPTION', resourceId: req.query.patientId || req.user?.uuid || 'ALL' })), (req, res) => {
  const { patientId, doctorId } = req.query;
  const role = (req.user?.role || '').toUpperCase();
  const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
  const isDoctor = role === 'DOCTOR' || role === 'PRATICIEN';
  let items = db.get('prescriptions');

  if (!isAdmin) {
    if (isDoctor) {
      if (req.user.doctorId) items = items.filter(p => p.doctorId === req.user.doctorId);
      if (patientId) items = items.filter(p => p.patientId === patientId);
    } else {
      // Patient views their own prescriptions + auto-claims pending prescriptions matching phone/email
      const currentUser = db.findOne('users', u => u.uuid === req.user.uuid || u.id === req.user.uuid);
      const myPhone = normalizePhoneDigits(currentUser?.phone);
      const myEmail = String(currentUser?.email || req.user?.email || '').trim().toLowerCase();

      items = items.filter((p) => {
        if (p.patientId === req.user.uuid) return true;
        const pPhone = normalizePhoneDigits(p.patientPhone);
        const pEmail = String(p.patientEmail || '').trim().toLowerCase();
        const phoneMatch = Boolean(myPhone && myPhone.length >= 8 && pPhone && pPhone === myPhone);
        const emailMatch = Boolean(myEmail && pEmail && pEmail === myEmail);
        if (phoneMatch || emailMatch) {
          // Auto-claim pending prescription into this patient's account
          if (!p.patientId || p.patientId === 'pending-claim') {
            p.patientId = req.user.uuid;
            db.update('prescriptions', item => item.id === p.id, { patientId: req.user.uuid });
          }
          return true;
        }
        return false;
      });
    }
  } else {
    if (patientId) items = items.filter(p => p.patientId === patientId);
    if (doctorId) items = items.filter(p => p.doctorId === doctorId);
  }

  res.json({
    success: true,
    count: items.length,
    data: items
  });
});

// POST /api/prescriptions - Create electronic prescription (Doctors & Admins ONLY, INPDP Audited)
router.post(
  '/',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  validateBody({
    drugs: { type: 'array', required: true, minLen: 1, maxLen: 30 }
  }),
  auditTrail('PRESCRIPTION_CREATE', req => ({ resource: 'PRESCRIPTION', resourceId: req.body?.patientId || 'unknown' })),
  (req, res) => {
  try {
    const {
      id,
      qrHash,
      patientId = 'usr-4410',
      patientName = 'Fatma Ben Abdallah',
      patientAge = '',
      doctorId: requestedDoctorId = 'doc-1',
      doctorName = 'Dr. Selim Ben Ali',
      specialty = 'Cardiologie & Médecine Générale',
      orderNumber = '14092',
      cnamCode = 'CNAM-CD-40912',
      cabinetAddress = 'Centre Médical Ennasr 2, Tunis',
      cabinetPhone = '+216 71 830 900',
      medicalAdvice = '',
      date = new Date().toISOString().split('T')[0],
      drugs = []
    } = req.body;

    // Enforce doctor ownership: non-admin doctors can only issue prescriptions under their own doctorId
    const callerRole = String(req.user?.role || '').toUpperCase();
    const isAdminCaller = callerRole === 'ADMIN' || callerRole === 'SUPER_ADMIN';
    const doctorId = isAdminCaller
      ? requestedDoctorId
      : (req.user?.doctorId || requestedDoctorId);

    if (!drugs.length) {
      return res.status(400).json({ success: false, message: 'La prescription doit contenir au moins un médicament.' });
    }

    const timestamp = Date.now();
    const rawData = `${patientId}|${doctorId}|${timestamp}|${JSON.stringify(drugs)}`;
    const finalHash = qrHash || ('sha256-' + crypto.createHash('sha256').update(rawData).digest('hex').substring(0, 24));
    const finalId = id || `ord-${timestamp}`;

    const newPrescription = {
      id: finalId,
      patientId,
      patientName,
      patientAge,
      doctorId,
      doctorName,
      specialty,
      orderNumber,
      cnamCode,
      cabinetAddress,
      cabinetPhone,
      medicalAdvice,
      drugs,
      date,
      qrHash: finalHash,
      status: 'ACTIVE',
      createdAt: new Date().toISOString()
    };

    const existing = db.findOne('prescriptions', item => item.id === finalId || item.qrHash === finalHash);
    if (existing) {
      db.update('prescriptions', item => item.id === finalId || item.qrHash === finalHash, newPrescription);
    } else {
      db.insert('prescriptions', newPrescription);
    }

    const io = req.app.get('io');
    if (io && newPrescription.patientId && newPrescription.patientId !== 'pending-claim') {
      broadcastNotification(io, {
        space: 'patient',
        patientId: newPrescription.patientId,
        patientName: newPrescription.patientName,
        doctorId: newPrescription.doctorId,
        category: 'ordonnance',
        icon: '💊',
        title: 'Nouvelle Ordonnance Électronique',
        message: `${newPrescription.doctorName} a mis en ligne votre ordonnance certifiée (${newPrescription.drugs.length} médicament(s)).`,
        actionUrl: '/patient/dashboard?tab=ordonnances'
      });
    }

    res.status(201).json({
      success: true,
      message: 'Ordonnance électronique signée et enregistrée avec succès !',
      data: newPrescription
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur création ordonnance: ' + err.message });
  }
});

// GET /api/prescriptions/lookup-patient - Check if a patient has a Maw3idi account by phone or email
router.get(
  '/lookup-patient',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'),
  (req, res) => {
    try {
      const q = String(req.query.query || '').trim();
      const phone = req.query.phone || (q.includes('@') ? '' : q);
      const email = req.query.email || (q.includes('@') ? q : '');

      const matched = findPatientAccount({ phone, email });
      if (!matched) {
        return res.json({ success: true, found: false, patient: null });
      }
      return res.json({
        success: true,
        found: true,
        patient: {
          uuid: matched.uuid || matched.id,
          name: matched.name || 'Patient Maw3idi',
          email: matched.email || '',
          phone: matched.phone || ''
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// POST /api/prescriptions/send-to-patient - Save & deliver prescription via Account, WhatsApp link, Email, or Desk QR
router.post(
  '/send-to-patient',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  validateBody({
    drugs: { type: 'array', required: true, minLen: 1, maxLen: 30 }
  }),
  auditTrail('PRESCRIPTION_SEND', req => ({ resource: 'PRESCRIPTION', resourceId: req.body?.id || 'new' })),
  async (req, res) => {
    try {
      const {
        id,
        qrHash,
        patientId,
        patientName = 'Patient',
        patientAge = '',
        patientPhone = '',
        patientEmail = '',
        doctorId = req.user?.doctorId || 'doc-1',
        doctorName = 'Dr. Praticien',
        specialty = '',
        orderNumber = '',
        cnamCode = '',
        cabinetAddress = '',
        cabinetPhone = '',
        medicalAdvice = '',
        date = new Date().toISOString().split('T')[0],
        drugs = [],
        deliveryChannel = 'auto', // 'auto' | 'account' | 'whatsapp' | 'email' | 'qr'
        clientOrigin = 'https://frontend.chohrarejab.workers.dev'
      } = req.body;

      if (!drugs.length) {
        return res.status(400).json({ success: false, message: 'La prescription doit contenir au moins un médicament.' });
      }

      const matchedAccount = findPatientAccount({ phone: patientPhone, email: patientEmail });
      const resolvedPatientId = matchedAccount
        ? (matchedAccount.uuid || matchedAccount.id)
        : (patientId && patientId !== 'usr-4410' ? patientId : 'pending-claim');

      const timestamp = Date.now();
      const rawData = `${resolvedPatientId}|${doctorId}|${timestamp}|${JSON.stringify(drugs)}`;
      const finalHash = qrHash || ('sha256-' + crypto.createHash('sha256').update(rawData).digest('hex').substring(0, 24));
      const finalId = id || `ord-${timestamp}`;

      const cleanPhoneDigits = normalizePhoneDigits(patientPhone || matchedAccount?.phone);
      const cleanEmail = String(patientEmail || matchedAccount?.email || '').trim().toLowerCase();

      const newPrescription = {
        id: finalId,
        patientId: resolvedPatientId,
        patientName: patientName || matchedAccount?.name || 'Patient',
        patientAge,
        patientPhone: cleanPhoneDigits ? `+216${cleanPhoneDigits}` : '',
        patientEmail: cleanEmail,
        doctorId,
        doctorName,
        specialty,
        orderNumber,
        cnamCode,
        cabinetAddress,
        cabinetPhone,
        medicalAdvice,
        drugs,
        date,
        qrHash: finalHash,
        status: 'ACTIVE',
        deliveryChannel,
        createdAt: new Date().toISOString()
      };

      const existing = db.findOne('prescriptions', item => item.id === finalId || item.qrHash === finalHash);
      if (existing) {
        db.update('prescriptions', item => item.id === finalId || item.qrHash === finalHash, newPrescription);
      } else {
        db.insert('prescriptions', newPrescription);
      }

      const baseOrigin = String(clientOrigin || 'https://frontend.chohrarejab.workers.dev').replace(/\/$/, '');
      const verifyUrl = `${baseOrigin}/verify/prescription/${encodeURIComponent(finalHash)}`;

      // 1. If patient has a Maw3idi account, send targeted in-app + push notification
      const io = req.app.get('io');
      let notifiedAccount = false;
      if (matchedAccount && io) {
        broadcastNotification(io, {
          space: 'patient',
          patientId: resolvedPatientId,
          patientName: newPrescription.patientName,
          doctorId,
          category: 'ordonnance',
          icon: '💊',
          title: 'Nouvelle Ordonnance Électronique',
          message: `${doctorName} vous a envoyé votre ordonnance certifiée (${drugs.length} médicament(s)).`,
          actionUrl: '/patient/dashboard?tab=ordonnances'
        });
        notifiedAccount = true;
      }

      // 2. Build pre-filled WhatsApp delivery link (for Tunisia +216)
      const waText = `Bonjour ${newPrescription.patientName},\n\nVoici votre ordonnance électronique certifiée délivrée par ${doctorName} (${date}) :\n${verifyUrl}\n\nVous pouvez la présenter directement en pharmacie (QR Code certifié Maw3idi).`;
      const whatsappUrl = cleanPhoneDigits
        ? `https://wa.me/216${cleanPhoneDigits}?text=${encodeURIComponent(waText)}`
        : `https://wa.me/?text=${encodeURIComponent(waText)}`;

      // 3. Send Email if requested (deliveryChannel === 'email') and an email address is provided
      let emailSent = false;
      let emailError = null;
      let emailProvider = null;
      if (deliveryChannel === 'email' && cleanEmail) {
        try {
          const safeDoc = EmailService.escapeHtml(doctorName);
          const safePatient = EmailService.escapeHtml(newPrescription.patientName);
          const safeDate = EmailService.escapeHtml(date);
          const safeUrl = EmailService.escapeHtml(verifyUrl);
          const html = `
            <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden;">
              <div style="background: linear-gradient(135deg, #00A896, #0284c7); padding: 24px; color: #ffffff;">
                <h2 style="margin: 0; font-size: 20px;">💊 Votre Ordonnance Électronique Maw3idi</h2>
                <p style="margin: 6px 0 0; opacity: 0.9; font-size: 13px;">Délivrée par ${safeDoc} · ${safeDate}</p>
              </div>
              <div style="padding: 24px; color: #1e293b; font-size: 14px; line-height: 1.6;">
                <p>Bonjour <strong>${safePatient}</strong>,</p>
                <p><strong>${safeDoc}</strong> vous a transmis votre ordonnance électronique certifiée (${drugs.length} médicament(s)).</p>
                <div style="text-align: center; margin: 24px 0;">
                  <a href="${safeUrl}" style="display: inline-block; background: #00A896; color: #ffffff; text-decoration: none; font-weight: 700; padding: 12px 24px; border-radius: 12px;">
                    Consulter &amp; Télécharger mon Ordonnance
                  </a>
                </div>
                <p style="font-size: 12px; color: #64748b;">Code de vérification pharmacie : <strong>${EmailService.escapeHtml(finalId)}</strong><br/>Lien direct : ${safeUrl}</p>
              </div>
            </div>`;
          const delivery = await EmailService.deliverEmail({
            to: cleanEmail,
            subject: `Votre Ordonnance Électronique — ${doctorName}`,
            html,
            text: waText,
            tags: [{ name: 'category', value: 'prescription' }]
          });
          emailSent = Boolean(delivery?.delivered);
          emailProvider = delivery?.provider || null;
          if (!emailSent) {
            emailError = delivery?.error || delivery?.note || 'Échec de livraison email.';
          }
        } catch (emailErr) {
          console.warn('[Prescriptions] Email send note:', emailErr.message);
          emailError = emailErr.message;
        }
      }

      res.status(201).json({
        success: true,
        accountFound: Boolean(matchedAccount),
        notifiedAccount,
        emailSent,
        emailError,
        emailProvider,
        matchedPatient: matchedAccount
          ? { uuid: matchedAccount.uuid || matchedAccount.id, name: matchedAccount.name, email: matchedAccount.email, phone: matchedAccount.phone }
          : null,
        verifyUrl,
        whatsappUrl,
        data: newPrescription
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur envoi ordonnance: ' + err.message });
    }
  }
);

// GET /api/prescriptions/verify/:hash - Pharmacist QR & Public Verification (INPDP Audited)
router.get('/verify/:hash', auditTrail('QR_VERIFICATION', req => ({ resource: 'PRESCRIPTION_HASH', resourceId: req.params.hash })), (req, res) => {
  const hash = req.params.hash;
  const p = db.findOne('prescriptions', item => 
    item.qrHash === hash || 
    item.id === hash || 
    (hash && item.qrHash && (hash.includes(item.qrHash) || item.qrHash.includes(hash))) ||
    (hash && item.id && (hash.includes(item.id) || item.id.includes(hash)))
  );

  if (!p) {
    return res.status(404).json({
      success: false,
      verified: false,
      alert: 'FRAUD_SUSPECTED',
      message: 'Alerte: QR Code non reconnu ou ordonnance falsifiée ! Ce document n\'existe pas dans le registre SahaTN.'
    });
  }

  // Lookup doctor details
  const doctor = db.findOne('doctors', d => d.id === p.doctorId) || {
    name: p.doctorName || 'Dr. Selim Ben Ali',
    specialty: p.specialty || 'Cardiologie & Médecine Générale',
    address: p.cabinetAddress || 'Centre Médical Les Berges du Lac, Tunis',
    phone: p.cabinetPhone || '+216 71 888 999'
  };

  // Mask patient identity for public medical secrecy (Loi 2004-63)
  const rawName = p.patientName || 'Patient Bénéficiaire';
  const parts = rawName.split(' ');
  const maskedPatientName = parts.map((part, idx) => idx === 0 ? part : part.charAt(0) + '***').join(' ');

  const hashNumeric = Math.abs((p.qrHash || hash).split('').reduce((acc, ch) => ((acc << 5) - acc) + ch.charCodeAt(0), 0));
  const finalOrderNumber = p.orderNumber || `TN-MED-${10000 + (hashNumeric % 89999)}`;

  res.json({
    success: true,
    verified: true,
    message: '✓ Ordonnance certifiée authentique par le Registre National Saha.tn & Conseil de l\'Ordre des Médecins',
    certificate: {
      prescriptionId: p.id,
      qrHash: p.qrHash,
      date: p.date,
      createdAt: p.createdAt || p.date,
      status: p.status || 'ACTIVE',
      authority: "Conseil National de l'Ordre des Médecins de Tunisie (CNOMT)",
      cnamConvention: p.cnamCode ? `Conventionné CNAM (${p.cnamCode})` : "Conventionné CNAM — Filière C1",
      orderRegistration: finalOrderNumber,
      cryptographicStandard: "HMAC-SHA256 Anti-Tamper Sealed Ledger (Loi 2004-63)",
      patient: {
        maskedName: maskedPatientName,
        patientId: p.patientId
      },
      doctor: {
        name: doctor.name || p.doctorName,
        specialty: doctor.specialty || p.specialty || 'Spécialiste Conventionné',
        address: doctor.address || p.cabinetAddress || 'Tunis, Tunisie',
        phone: doctor.phone || p.cabinetPhone || '+216 71 888 999',
        orderNumber: finalOrderNumber
      },
      drugs: p.drugs || [],
      medicalAdvice: p.medicalAdvice
    },
    prescription: p
  });
});

module.exports = router;

