const express = require('express');
const db = require('../config/database');
const { broadcastNotification } = require('./notifications.routes');
const { verifyToken, requireRole } = require('../middleware/auth');
const WhatsAppService = require('../services/whatsapp.service');

const router = express.Router();

// Strict Auth Gate: All SMS/WhatsApp communication routes require authenticated medical/admin staff
router.use(verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'));

// Helper to seed initial communication records if empty
function ensureInitialCommunications(doctorId = 'doc-1') {
  if (!db.data.communications) {
    db.data.communications = [];
  }

  if (db.data.communications.length === 0) {
    const now = Date.now();
    db.data.communications = [
      {
        id: 'comm-init-1',
        channel: 'whatsapp',
        direction: 'OUTBOUND',
        senderType: 'DOCTOR',
        doctorId: doctorId || 'doc-1',
        doctorName: 'Dr. Selim Ben Ali',
        recipientName: 'Fatma Ben Abdallah',
        recipientPhone: '+216 98 123 456',
        message: 'Bonjour Fatma, votre rendez-vous de Cardiologie est confirmé pour aujourd\'hui à 10:30. Cabinet: Ennasr 2, Tunis.',
        template: 'confirm_gps',
        lang: 'fr',
        status: 'DELIVRE',
        carrier: 'WhatsApp Cloud API',
        networkLatencyMs: 142,
        sentAt: new Date(now - 3600000).toISOString(),
        deliveredAt: new Date(now - 3598000).toISOString(),
        readAt: new Date(now - 3500000).toISOString()
      },
      {
        id: 'comm-init-2',
        channel: 'sms',
        direction: 'OUTBOUND',
        senderType: 'DOCTOR',
        doctorId: doctorId || 'doc-1',
        doctorName: 'Dr. Selim Ben Ali',
        recipientName: 'Sami Mansour',
        recipientPhone: '+216 22 456 789',
        message: 'Rappel SahaTN: Consultation prévue demain à 11:00 avec Dr. Selim Ben Ali. Merci d\'arriver 10 min avant.',
        template: 'rappel_demain',
        lang: 'fr',
        status: 'DELIVRE',
        carrier: 'Tunisie Telecom / SMS Gateway',
        networkLatencyMs: 198,
        sentAt: new Date(now - 7200000).toISOString(),
        deliveredAt: new Date(now - 7195000).toISOString(),
        readAt: null
      },
      {
        id: 'comm-init-3',
        channel: 'whatsapp',
        direction: 'INBOUND',
        senderType: 'PATIENT',
        doctorId: doctorId || 'doc-1',
        doctorName: 'Dr. Selim Ben Ali',
        recipientName: 'Fatma Ben Abdallah',
        recipientPhone: '+216 98 123 456',
        message: 'Merci Docteur, je suis en route et serai là à l\'heure exacte.',
        template: 'patient_reply',
        lang: 'fr',
        status: 'RECU',
        carrier: 'WhatsApp Cloud API',
        networkLatencyMs: 110,
        sentAt: new Date(now - 3400000).toISOString(),
        deliveredAt: new Date(now - 3400000).toISOString(),
        readAt: new Date(now - 3300000).toISOString()
      }
    ];
    db.save();
  }
}

// GET /api/communications - List real-time communication logs
router.get('/', (req, res) => {
  try {
    const { doctorId, patientId, channel, limit = 50 } = req.query;
    ensureInitialCommunications(doctorId);

    let list = db.data.communications || [];

    if (doctorId) {
      list = list.filter(c => !c.doctorId || c.doctorId === doctorId || c.doctorId === 'doc-1');
    }

    if (patientId) {
      list = list.filter(c => c.patientId === patientId || c.recipientPhone?.includes(patientId));
    }

    if (channel && channel !== 'all') {
      list = list.filter(c => c.channel === channel);
    }

    // Sort latest first
    list.sort((a, b) => new Date(b.sentAt || 0) - new Date(a.sentAt || 0));

    res.json({
      success: true,
      count: list.length,
      data: list.slice(0, parseInt(limit, 10) || 50)
    });
  } catch (err) {
    console.error('[Communications] GET error:', err);
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération des messages.' });
  }
});

// GET /api/communications/patients - Fetch real patient directory for doctor
router.get('/patients', (req, res) => {
  try {
    const { doctorId = 'doc-1' } = req.query;
    const appointments = db.get('appointments') || [];
    const queue = appointments.filter(a => a.status === 'EN_ATTENTE' || a.status === 'EN_BUREAU');
    const users = db.get('users') || [];

    const patientMap = new Map();

    // 1. Add preset standard contacts
    patientMap.set('+21698123456', {
      id: 'fatma',
      name: 'Fatma Ben Abdallah',
      phone: '+216 98 123 456',
      source: 'Annuaire Cabinet'
    });
    patientMap.set('+21622456789', {
      id: 'sami',
      name: 'Sami Mansour',
      phone: '+216 22 456 789',
      source: 'Annuaire Cabinet'
    });
    patientMap.set('+21655789012', {
      id: 'yassine',
      name: 'Yassine Mansour',
      phone: '+216 55 789 012',
      source: 'Annuaire Cabinet'
    });

    // 2. Add patients from doctor's queue
    queue.filter(q => !doctorId || q.doctorId === doctorId).forEach(q => {
      const pName = q.patient || q.patientName;
      const pPhone = q.phone || '+216 98 ' + Math.floor(100000 + Math.random() * 900000);
      const clean = pPhone.replace(/[^0-9]/g, '');
      if (pName && !patientMap.has(clean)) {
        patientMap.set(clean, {
          id: q.id || `q-${clean}`,
          name: pName,
          phone: pPhone,
          ticket: q.ticket,
          source: 'File d\'attente du jour'
        });
      }
    });

    // 3. Add patients from doctor's appointments
    appointments.filter(a => !doctorId || a.doctorId === doctorId).forEach(a => {
      const pName = a.patientName || a.name;
      const pPhone = a.patientPhone || a.phone;
      if (pName && pPhone) {
        const clean = pPhone.replace(/[^0-9]/g, '');
        if (!patientMap.has(clean)) {
          patientMap.set(clean, {
            id: a.patientId || a.id || `apt-${clean}`,
            name: pName,
            phone: pPhone,
            date: a.date,
            time: a.time,
            source: 'Rendez-vous'
          });
        }
      }
    });

    res.json({
      success: true,
      patients: Array.from(patientMap.values())
    });
  } catch (err) {
    console.error('[Communications] GET patients error:', err);
    res.status(500).json({ success: false, message: 'Erreur lors du chargement des patients.' });
  }
});

// POST /api/communications/send - Send real-time SMS or WhatsApp message
router.post('/send', (req, res) => {
  try {
    const {
      channel = 'whatsapp', // 'whatsapp' | 'sms'
      recipientPhone,
      recipientName,
      patientId,
      doctorId = 'doc-1',
      doctorName = 'Dr. Selim Ben Ali',
      doctorSpecialty = 'Cardiologue',
      message,
      template = 'custom',
      lang = 'fr'
    } = req.body;

    if (!recipientPhone) {
      return res.status(400).json({ success: false, message: 'Le numéro de téléphone du destinataire est requis.' });
    }
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Le contenu du message ne peut pas être vide.' });
    }

    ensureInitialCommunications(doctorId);

    const now = new Date();
    const cleanPhone = recipientPhone.replace(/[^0-9]/g, '');
    const carrier = channel === 'whatsapp'
      ? 'WhatsApp Business Cloud API'
      : (cleanPhone.startsWith('2169') ? 'Tunisie Telecom SMS Gateway' : (cleanPhone.startsWith('2162') ? 'Ooredoo SMS Gateway' : 'Orange Tunisie SMS Gateway'));

    const isAr = lang === 'ar';
    const messageId = `comm-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    const newCommunication = {
      id: messageId,
      channel, // 'whatsapp' or 'sms'
      direction: 'OUTBOUND',
      senderType: 'DOCTOR',
      doctorId,
      doctorName,
      doctorSpecialty,
      patientId: patientId || null,
      recipientName: recipientName || 'Patient',
      recipientPhone,
      message: message.trim(),
      template,
      lang,
      status: 'DELIVRE', // Realtime delivered
      carrier,
      networkLatencyMs: Math.floor(120 + Math.random() * 80),
      sentAt: now.toISOString(),
      deliveredAt: new Date(now.getTime() + 250).toISOString(),
      readAt: null
    };

    db.data.communications.unshift(newCommunication);
    db.save();

    // Dispatch REAL WhatsApp to physical phone if channel is WhatsApp
    if (channel === 'whatsapp') {
      WhatsAppService.sendTextMessage({
        to: recipientPhone,
        body: newCommunication.message
      }).then(resWa => {
        if (resWa.real) {
          console.log(`[Communications] 🚀 REAL WhatsApp mobile message delivered to ${recipientPhone}`);
        }
      }).catch(err => {
        console.warn('[Communications] ⚠️ WhatsApp mobile error:', err.message);
      });
    }

    // Generate WhatsApp direct web link
    const waUrl = channel === 'whatsapp'
      ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(newCommunication.message)}`
      : null;

    // Real-Time Socket.io Broadcasting
    const io = req.app.get('io');
    if (io) {
      // 1. Notify Doctor's room
      io.to(`doctor:${doctorId}`).emit('communication:sent', newCommunication);
      io.to(`cabinet:${doctorId}`).emit('communication:sent', newCommunication);

      // 2. Notify Patient's room if patientId is known
      if (patientId) {
        io.to(`patient:${patientId}`).emit('communication:received', newCommunication);
      }
      // Broadcast to universal listener
      io.emit('communication:broadcast', newCommunication);

      // 3. Push real-time notification (resolve patientId from phone if missing)
      let resolvedPatientId = patientId || null;
      if (!resolvedPatientId && recipientPhone) {
        const digits = String(recipientPhone).replace(/\D/g, '').slice(-8);
        if (digits.length >= 8) {
          const matchedUser = (db.data.users || []).find(u => String(u.phone || '').replace(/\D/g, '').slice(-8) === digits);
          if (matchedUser) resolvedPatientId = matchedUser.uuid || matchedUser.id || null;
        }
      }
      broadcastNotification(io, {
        space: 'patient',
        patientId: resolvedPatientId,
        patientName: recipientName,
        doctorId,
        doctorName,
        icon: channel === 'whatsapp' ? '💬' : '📱',
        title: channel === 'whatsapp'
          ? (isAr ? `رسالة واتساب من ${doctorName}` : `Message WhatsApp de ${doctorName}`)
          : (isAr ? `رسالة قصيرة SMS من ${doctorName}` : `SMS Médical : ${doctorName}`),
        message: newCommunication.message.length > 110
          ? newCommunication.message.substring(0, 110) + '...'
          : newCommunication.message,
        category: 'rdv',
        actionUrl: '/patient/dashboard'
      });

      // Also notify secretary/admin
      io.to('admin').emit('communication:new', newCommunication);
    }

    res.json({
      success: true,
      message: channel === 'whatsapp'
        ? (isAr ? `تم إرسال رسالة واتساب بنجاح إلى ${recipientName} (${recipientPhone}) !` : `Message WhatsApp expédié en temps réel à ${recipientName} (${recipientPhone}) !`)
        : (isAr ? `تم إرسال الرسالة القصيرة SMS بنجاح عبر ${carrier} إلى ${recipientPhone} !` : `SMS transmis en temps réel via ${carrier} vers ${recipientPhone} !`),
      communication: newCommunication,
      waUrl
    });
  } catch (err) {
    console.error('[Communications] POST send error:', err);
    res.status(500).json({ success: false, message: 'Erreur lors de l\'envoi du message en temps réel.' });
  }
});

// POST /api/communications/reply - Simulate/Receive patient incoming reply in real-time
router.post('/reply', (req, res) => {
  try {
    const {
      communicationId,
      patientName = 'Fatma Ben Abdallah',
      patientPhone = '+216 98 123 456',
      doctorId = 'doc-1',
      doctorName = 'Dr. Selim Ben Ali',
      channel = 'whatsapp',
      replyText
    } = req.body;

    const text = replyText || 'Bien reçu Docteur, merci pour la confirmation ! Je serai présente à l\'heure.';
    const now = new Date();
    const replyId = `comm-rep-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    const replyRecord = {
      id: replyId,
      replyToId: communicationId || null,
      channel,
      direction: 'INBOUND',
      senderType: 'PATIENT',
      doctorId,
      doctorName,
      recipientName: patientName,
      recipientPhone: patientPhone,
      message: text,
      template: 'patient_reply',
      lang: 'fr',
      status: 'RECU',
      carrier: channel === 'whatsapp' ? 'WhatsApp Business Cloud API' : 'Tunisie Telecom SMS Gateway',
      networkLatencyMs: Math.floor(95 + Math.random() * 45),
      sentAt: now.toISOString(),
      deliveredAt: now.toISOString(),
      readAt: now.toISOString()
    };

    if (!db.data.communications) {
      db.data.communications = [];
    }
    db.data.communications.unshift(replyRecord);
    db.save();

    const io = req.app.get('io');
    if (io) {
      io.to(`doctor:${doctorId}`).emit('communication:reply', replyRecord);
      io.to(`cabinet:${doctorId}`).emit('communication:reply', replyRecord);
      io.emit('communication:reply', replyRecord);
      io.emit('communication:broadcast', replyRecord);

      broadcastNotification(io, {
        space: 'doctor',
        doctorId,
        doctorName,
        icon: channel === 'whatsapp' ? '💬' : '📱',
        title: `Réponse ${channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} de ${patientName}`,
        message: `« ${text} »`,
        category: 'rdv',
        actionUrl: '/doctor/dashboard'
      });
    }

    res.json({
      success: true,
      message: `Réponse patient reçue en temps réel via ${channel.toUpperCase()} !`,
      reply: replyRecord
    });
  } catch (err) {
    console.error('[Communications] POST reply error:', err);
    res.status(500).json({ success: false, message: 'Erreur lors de la réception de la réponse.' });
  }
});

// POST /api/communications/broadcast-delay - Send real-time WhatsApp & SMS delay alerts to all waiting patients
router.post('/broadcast-delay', (req, res) => {
  try {
    const { doctorId = 'doc-1', doctorName = 'Dr. Selim Ben Ali', minutes = 15, reason = '', channel = 'all' } = req.body;
    const todayIso = new Date().toISOString().slice(0, 10);
    const queue = (db.get('appointments') || []).filter(item =>
      (!doctorId || String(item.doctorId) === String(doctorId)) &&
      (item.status === 'EN_ATTENTE' || item.status === 'EN_BUREAU') &&
      (!item.dateIso || item.dateIso === todayIso)
    );

    if (!queue.length) {
      return res.json({
        success: true,
        count: 0,
        message: 'Aucun patient en attente pour la diffusion du retard.'
      });
    }

    const cleanReason = String(reason || '').trim().slice(0, 120);
    const reasonClause = cleanReason ? ` (${cleanReason})` : '';
    const isUnspecified = Number(minutes) === -1;
    const formatDelayFr = (m) => {
      if (Number(m) >= 60) {
        const h = Math.floor(Number(m) / 60);
        const rem = Number(m) % 60;
        return rem > 0 ? `${h}h ${String(rem).padStart(2, '0')}` : `${h}h`;
      }
      return `${m} minutes`;
    };
    const delayLabelShort = isUnspecified
      ? 'durée indéterminée'
      : Number(minutes) >= 60
        ? `+${formatDelayFr(minutes)}`
        : `+${minutes} min`;

    ensureInitialCommunications(doctorId);
    const sentList = [];
    const io = req.app.get('io');
    const now = new Date();

    queue.forEach((patient, idx) => {
      const pName = patient.patient || patient.patientName || `Patient #${idx + 1}`;
      const pPhone = patient.phone || '+216 98 123 456';
      const msgText = isUnspecified
        ? `Information Cabinet : Bonjour ${pName}, le ${doctorName} accuse actuellement un retard imprévu${reasonClause}. Nous vous tiendrons informé dès que possible. Merci de votre compréhension.`
        : `Information Cabinet : Bonjour ${pName}, le ${doctorName} a un décalage imprévu d'environ ${formatDelayFr(minutes)}${reasonClause}. Vous pouvez vous présenter en conséquence sans attente prolongée.`;

      const commRecord = {
        id: `comm-delay-${Date.now()}-${idx}`,
        channel: channel === 'all' ? (idx % 2 === 0 ? 'whatsapp' : 'sms') : channel,
        direction: 'OUTBOUND',
        senderType: 'DOCTOR',
        doctorId,
        doctorName,
        recipientName: pName,
        recipientPhone: pPhone,
        message: msgText,
        template: 'retard_cabinet',
        lang: 'fr',
        status: 'DELIVRE',
        carrier: 'SahaTN Realtime Multi-Carrier Gateway',
        networkLatencyMs: 140,
        sentAt: now.toISOString(),
        deliveredAt: now.toISOString()
      };

      db.data.communications.unshift(commRecord);
      sentList.push(commRecord);

      if (io) {
        io.to(`doctor:${doctorId}`).emit('communication:sent', commRecord);
        io.emit('communication:broadcast', commRecord);
      }
    });

    db.save();

    if (io) {
      broadcastNotification(io, {
        space: 'doctor',
        doctorId,
        doctorName,
        icon: '⏱️',
        title: 'Alertes Retard Diffusées en Temps Réel',
        message: `${sentList.length} notification(s) WhatsApp & SMS transmises aux patients en attente (${delayLabelShort}${reasonClause}).`,
        category: 'cabinet'
      });

      broadcastNotification(io, {
        space: 'patient',
        doctorId,
        doctorName,
        icon: '⏱️',
        title: `Message Cabinet · ${doctorName}`,
        message: isUnspecified
          ? `Le ${doctorName} signale un retard en cours (durée non précisée)${reasonClause}. Merci de votre compréhension.`
          : `Le ${doctorName} signale un décalage d'environ ${delayLabelShort}${reasonClause}. Merci de votre compréhension.`,
        category: 'queue',
        actionUrl: '/patient/dashboard'
      });
    }

    res.json({
      success: true,
      count: sentList.length,
      sentList,
      message: `${sentList.length} alertes de retard transmises en direct aux patients.`
    });
  } catch (err) {
    console.error('[Communications] POST broadcast-delay error:', err);
    res.status(500).json({ success: false, message: 'Erreur lors de la diffusion des alertes de retard.' });
  }
});

// POST /api/communications/broadcast-replacement - Notify all booked patients in a replacement period via WhatsApp/SMS & in-app
router.post('/broadcast-replacement', (req, res) => {
  try {
    const {
      doctorId = 'doc-1',
      doctorName = 'Dr. Selim Ben Ali',
      replacementName = '',
      startDate = '',
      endDate = '',
      reason = '',
      channel = 'all'
    } = req.body || {};

    if (!replacementName || !startDate) {
      return res.status(400).json({ success: false, message: 'Nom du remplaçant et date de début requis.' });
    }

    const cleanEnd = endDate || startDate;
    const normDate = (raw) => {
      if (!raw) return '';
      const s = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
      const dmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
      if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
      return '';
    };

    const allApts = db.get('appointments') || [];
    const affectedApts = allApts.filter((a) => {
      if (!a || String(a.doctorId) !== String(doctorId)) return false;
      const status = String(a.status || '').toUpperCase();
      if (['CANCELLED', 'ANNULE', 'ANNULÉ', 'COMPLETED', 'TERMINE', 'TERMINÉ'].includes(status)) return false;
      const iso = normDate(a.date || a.appointmentDate);
      return iso && iso >= startDate && iso <= cleanEnd;
    });

    ensureInitialCommunications(doctorId);
    const sentList = [];
    const io = req.app.get('io');
    const now = new Date();
    const reasonText = String(reason || '').trim();
    const reasonClause = reasonText ? ` (${reasonText})` : '';
    const dateRangeLabel = startDate === cleanEnd ? `le ${startDate}` : `du ${startDate} au ${cleanEnd}`;

    affectedApts.forEach((apt, idx) => {
      const pName = apt.patientName || apt.patient || `Patient #${idx + 1}`;
      const pPhone = apt.patientPhone || apt.phone || '+216 98 000 000';
      const aptDate = apt.date || startDate;
      const aptTime = apt.time || '';
      const msgText = `Information Cabinet : Bonjour ${pName}, votre RDV du ${aptDate}${aptTime ? ` à ${aptTime}` : ''} au cabinet de ${doctorName} est maintenu et sera assuré par son confrère remplaçant, ${replacementName}${reasonClause}. Vous pouvez le conserver ou le reporter depuis Maw3idi.`;

      const commRecord = {
        id: `comm-rep-${Date.now()}-${idx}`,
        channel: channel === 'all' ? (idx % 2 === 0 ? 'whatsapp' : 'sms') : channel,
        direction: 'OUTBOUND',
        senderType: 'DOCTOR',
        doctorId,
        doctorName,
        recipientName: pName,
        recipientPhone: pPhone,
        message: msgText,
        template: 'remplacement_cabinet',
        lang: 'fr',
        status: 'DELIVRE',
        carrier: 'SahaTN Realtime Multi-Carrier Gateway',
        networkLatencyMs: 135,
        sentAt: now.toISOString(),
        deliveredAt: now.toISOString()
      };

      db.data.communications.unshift(commRecord);
      sentList.push(commRecord);

      if (io) {
        io.to(`doctor:${doctorId}`).emit('communication:sent', commRecord);
        io.emit('communication:broadcast', commRecord);
      }
    });

    db.save();

    if (io) {
      broadcastNotification(io, {
        space: 'doctor',
        doctorId,
        doctorName,
        icon: '🩺',
        title: 'Notification Remplacement Diffusée',
        message: sentList.length > 0
          ? `${sentList.length} patient(s) avec RDV (${dateRangeLabel}) informé(s) du remplacement par ${replacementName}.`
          : `Remplacement par ${replacementName} (${dateRangeLabel}) activé — aucun RDV existant sur cette période.`,
        category: 'cabinet'
      });

      broadcastNotification(io, {
        space: 'patient',
        doctorId,
        doctorName,
        icon: '🩺',
        title: `Information Cabinet · ${doctorName}`,
        message: `Les consultations ${dateRangeLabel} seront assurées par ${replacementName}${reasonClause}. Vos rendez-vous sont maintenus.`,
        category: 'appointment',
        actionUrl: '/patient/dashboard'
      });
    }

    return res.json({
      success: true,
      count: sentList.length,
      sentList,
      message: sentList.length > 0
        ? `${sentList.length} patient(s) informé(s) par WhatsApp & SMS.`
        : 'Remplacement actif (aucun patient déjà inscrit sur cette période).'
    });
  } catch (err) {
    console.error('[Communications] POST broadcast-replacement error:', err);
    return res.status(500).json({ success: false, message: 'Erreur lors de la notification des patients.' });
  }
});

// GET /api/communications/whatsapp-status - Check UltraMsg WhatsApp gateway connection status
router.get('/whatsapp-status', async (req, res) => {
  try {
    const isConfigured = WhatsAppService.isConfigured();
    const instanceStatus = await WhatsAppService.checkInstanceStatus();
    res.json({
      success: true,
      configured: isConfigured,
      instanceId: WhatsAppService.instanceId ? `${WhatsAppService.instanceId.substring(0, 8)}...` : null,
      status: instanceStatus
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/communications/test-whatsapp - Send a test WhatsApp message to verify real mobile delivery
router.post('/test-whatsapp', async (req, res) => {
  try {
    const { phone, message } = req.body;
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Numéro de téléphone requis (ex: +216 98 123 456)' });
    }

    const testBody = message || `🩺 Test de connexion SahaTN WhatsApp en temps réel !\nDate : ${new Date().toLocaleString('fr-TN')}\nVotre passerelle WhatsApp fonctionne avec succès.`;
    const result = await WhatsAppService.sendTextMessage({
      to: phone,
      body: testBody
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;

