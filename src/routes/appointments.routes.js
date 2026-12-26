const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../config/database');
const { verifyToken, optionalToken, requireRole } = require('../middleware/auth');
const { validateBody } = require('../middleware/validate.middleware');
const { broadcastNotification } = require('./notifications.routes');
const EmailService = require('../services/email.service');
const WhatsAppService = require('../services/whatsapp.service');
const {
  buildSlotKey,
  withSlotLock,
  getIdempotentResponse,
  setIdempotentResponse,
  allocateDailyTicket
} = require('../utils/concurrency');
const {
  APPOINTMENT_STATUS,
  normalizeAppointmentStatus,
  statusToLegacyStage,
  toQueueProjection
} = require('../utils/appointmentStatus');

const router = express.Router();

// Emit a lightweight, PII-free slot availability change event to all viewers of this doctor
function emitSlotUpdate(io, { doctorId, dateIso, time, status }) {
  if (!io || !doctorId || !time) return;
  let cleanTime = String(time).trim().replace('h', ':');
  if (/^\d:\d\d$/.test(cleanTime)) cleanTime = '0' + cleanTime;
  const payload = {
    doctorId,
    dateIso: dateIso || null,
    time: cleanTime,
    status: status || 'BOOKED', // 'BOOKED' | 'BLOCKED' | 'FREED'
    ts: Date.now()
  };
  io.to(`public:doctor:${doctorId}`)
    .to(`doctor:${doctorId}`)
    .to(`cabinet:${doctorId}`)
    .emit('slot:updated', payload);
  io.emit('slot:updated', payload);
}

// Helper to safely get YYYY-MM-DD in local time
function getLocalIsoDate(d = new Date()) {
  const dateObj = (typeof d === 'string' || typeof d === 'number') ? new Date(d) : d;
  if (isNaN(dateObj.getTime())) return new Date().toISOString().split('T')[0];
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, '0');
  const day = String(dateObj.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Helper to normalize any localized or relative date string into an ISO YYYY-MM-DD date
function normalizeAppointmentDate(dateInput, createdAt = null) {
  if (!dateInput) return getLocalIsoDate();
  let str = String(dateInput).trim();
  if (str.includes(' à ')) str = str.split(' à ')[0].trim();

  // Convert Eastern Arabic numerals (٠-٩) to Western (0-9)
  str = str.replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));

  // If already standard ISO YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

  // Match DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmyMatch) {
    const day = String(parseInt(dmyMatch[1], 10)).padStart(2, '0');
    const month = String(parseInt(dmyMatch[2], 10)).padStart(2, '0');
    const year = dmyMatch[3];
    return `${year}-${month}-${day}`;
  }

  const today = new Date();
  const lower = str.toLowerCase();

  // Arabic Month Dictionary (Tunisian & Middle Eastern variants)
  const arabicMonths = {
    'جانفي': 0, 'فيفري': 1, 'مارس': 2, 'أفريل': 3, 'افريل': 3, 'ماي': 4, 'جوان': 5,
    'جويلية': 6, 'جويليا': 6, 'أوت': 7, 'اوت': 7, 'سبتمبر': 8, 'أكتوبر': 9, 'اكتوبر': 9,
    'نوفمبر': 10, 'ديسمبر': 11,
    'يناير': 0, 'فبراير': 1, 'أبريل': 3, 'ابريل': 3, 'مايو': 4, 'يونيو': 5,
    'يوليو': 6, 'أغسطس': 7, 'اغسطس': 7
  };

  // Check specific Arabic date with month first
  for (const [arMonth, mIdx] of Object.entries(arabicMonths)) {
    if (str.includes(arMonth)) {
      const numMatch = str.match(/(\d{1,2})/);
      if (numMatch) {
        const dayNum = parseInt(numMatch[1], 10);
        let d = new Date(today.getFullYear(), mIdx, dayNum, 12, 0, 0);
        if (today.getTime() - d.getTime() > 180 * 86400000) {
          d = new Date(today.getFullYear() + 1, mIdx, dayNum, 12, 0, 0);
        }
        return getLocalIsoDate(d);
      }
    }
  }

  // French & Latin Month Dictionary
  const latinMonths = {
    'janv': 0, 'janvier': 0,
    'févr': 1, 'fevr': 1, 'février': 1,
    'mars': 2,
    'avr': 3, 'avril': 3,
    'mai': 4,
    'juin': 5,
    'juil': 6, 'juillet': 6,
    'août': 7, 'aout': 7,
    'sept': 8, 'septembre': 8,
    'oct': 9, 'octobre': 9,
    'nov': 10, 'novembre': 10,
    'déc': 11, 'dec': 11, 'décembre': 11
  };

  // Check specific Latin date with month first (e.g. "6 nov", "Aujourd'hui (6 nov.)")
  const numMatch = str.match(/(\d{1,2})/);
  if (numMatch) {
    const dayNum = parseInt(numMatch[1], 10);
    for (const [key, mIdx] of Object.entries(latinMonths)) {
      if (lower.includes(key)) {
        let d = new Date(today.getFullYear(), mIdx, dayNum, 12, 0, 0);
        if (today.getTime() - d.getTime() > 180 * 86400000) {
          d = new Date(today.getFullYear() + 1, mIdx, dayNum, 12, 0, 0);
        }
        return getLocalIsoDate(d);
      }
    }
  }

  // If createdAt exists and string is a relative keyword ("Aujourd'hui", "Demain")
  if (createdAt) {
    const cDate = new Date(createdAt);
    if (!isNaN(cDate.getTime())) {
      if (lower.includes('demain') || lower.includes('tomorrow') || lower.includes('غدا') || lower.includes('غداً')) {
        cDate.setDate(cDate.getDate() + 1);
      }
      return getLocalIsoDate(cDate);
    }
  }

  if (lower.includes('aujourd') || lower.includes('today') || lower.includes('اليوم')) {
    return getLocalIsoDate(today);
  }

  if (lower.includes('demain') || lower.includes('tomorrow') || lower.includes('غدا') || lower.includes('غداً')) {
    const tmr = new Date(today);
    tmr.setDate(tmr.getDate() + 1);
    return getLocalIsoDate(tmr);
  }

  // Attempt standard Date parsing
  const parsedD = new Date(str);
  if (!isNaN(parsedD.getTime())) {
    return getLocalIsoDate(parsedD);
  }

  return getLocalIsoDate(today);
}

// Check if a specific ISO date falls within a given leave object
function isDateInLeave(targetIso, leaveObj) {
  if (!leaveObj || !targetIso) return false;
  const startRaw = leaveObj.start || leaveObj.startDate || leaveObj.startIso;
  const endRaw = leaveObj.end || leaveObj.endDate || leaveObj.endIso;
  if (!startRaw || !endRaw) return false;
  const startIso = normalizeAppointmentDate(startRaw);
  const endIso = normalizeAppointmentDate(endRaw);
  return targetIso >= startIso && targetIso <= endIso;
}

// Get the active leave period for a doctor schedule on a specific ISO date
function getDoctorLeaveForDate(schedule, targetIso) {
  if (!schedule || !targetIso) return null;
  if (Array.isArray(schedule.leaves) && schedule.leaves.length > 0) {
    const match = schedule.leaves.find(l => l && isDateInLeave(targetIso, l));
    if (match) return match;
  }
  if (schedule.leave && isDateInLeave(targetIso, schedule.leave)) {
    return schedule.leave;
  }
  return null;
}

// Calculate available slots based on doctor's weekly schedule, leaves, and booked/blocked appointments
function calculateAvailableSlots(schedule, appointmentsForDay = [], dateInput = new Date()) {
  const dateObj = (typeof dateInput === 'string' || typeof dateInput === 'number') ? new Date(dateInput) : dateInput;
  const iso = getLocalIsoDate(dateObj);
  const dayNamesFr = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  const dayKey = dayNamesFr[dateObj.getDay()];

  const dayConfig = (schedule?.days && schedule.days[dayKey]) || { isOpen: (dayKey !== 'dimanche') };

  if (!dayConfig.isOpen) {
    return {
      dateIso: iso,
      dayKey,
      isOpen: false,
      onLeave: false,
      slots: [],
      bookedSlots: [],
      blockedSlots: [],
      reason: 'Fermé ce jour'
    };
  }

  const activeLeave = getDoctorLeaveForDate(schedule, iso);
  if (activeLeave) {
    return {
      dateIso: iso,
      dayKey,
      isOpen: false,
      onLeave: true,
      slots: [],
      bookedSlots: [],
      blockedSlots: [],
      reason: activeLeave.reason || 'Congé exceptionnel'
    };
  }

  const slotDuration = parseInt(schedule?.slotDuration || 30, 10);
  const slots = [];
  const seenSlots = new Set();

  function parseMinutes(tStr) {
    if (!tStr || typeof tStr !== 'string') return null;
    const trimmed = tStr.trim();
    if (!trimmed || trimmed === '--' || /sans|ferm[eé]/i.test(trimmed)) return null;
    const parts = trimmed.replace('h', ':').split(':');
    const h = parseInt(parts[0], 10);
    const m = parseInt(parts[1] || '0', 10);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return h * 60 + m;
  }

  function formatTime(mins) {
    const h = String(Math.floor(mins / 60)).padStart(2, '0');
    const m = String(mins % 60).padStart(2, '0');
    return `${h}:${m}`;
  }

  const hasExplicitMatin = dayConfig.matinStart !== undefined || dayConfig.matinEnd !== undefined;
  const hasExplicitAprem = dayConfig.apremStart !== undefined || dayConfig.apremEnd !== undefined;
  const matinStart = hasExplicitMatin ? parseMinutes(dayConfig.matinStart) : parseMinutes('08:30');
  const matinEnd = hasExplicitMatin ? parseMinutes(dayConfig.matinEnd) : parseMinutes('13:00');
  const apremStart = hasExplicitAprem ? parseMinutes(dayConfig.apremStart) : parseMinutes('14:00');
  const apremEnd = hasExplicitAprem ? parseMinutes(dayConfig.apremEnd) : parseMinutes('18:30');

  // Morning slots
  if (matinStart !== null && matinEnd !== null && matinEnd > matinStart) {
    for (let t = matinStart; t < matinEnd; t += slotDuration) {
      const f = formatTime(t);
      if (!seenSlots.has(f)) {
        seenSlots.add(f);
        slots.push(f);
      }
    }
  }

  // Afternoon slots
  if (apremStart !== null && apremEnd !== null && apremEnd > apremStart) {
    for (let t = apremStart; t < apremEnd; t += slotDuration) {
      const f = formatTime(t);
      if (!seenSlots.has(f)) {
        seenSlots.add(f);
        slots.push(f);
      }
    }
  }

  const bookedSet = new Set();
  const blockedSet = new Set();

  appointmentsForDay.forEach(a => {
    if (a.status === 'CANCELLED' || a.status === 'ANNULE') return;
    const aIso = a.dateIso || normalizeAppointmentDate(a.date);
    if (aIso === iso) {
      let aTime = (a.time || '').trim().replace('h', ':');
      if (/^\d:\d\d$/.test(aTime)) aTime = '0' + aTime;
      if (a.status === 'BLOCKED') {
        blockedSet.add(aTime);
      } else {
        bookedSet.add(aTime);
      }
    }
  });

  const now = new Date();
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const isToday = (iso === todayIso);
  const isPastDay = (iso < todayIso);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  const freeSlots = slots.filter(s => {
    if (bookedSet.has(s) || blockedSet.has(s)) return false;
    if (isPastDay) return false;
    if (isToday) {
      const slotMins = parseMinutes(s);
      if (slotMins !== null && slotMins <= currentMinutes) return false;
    }
    return true;
  });

  return {
    dateIso: iso,
    dayKey,
    isOpen: true,
    onLeave: false,
    slots: freeSlots,
    availableSlots: freeSlots,
    allSlots: slots,
    bookedSlots: Array.from(bookedSet),
    blockedSlots: Array.from(blockedSet)
  };
}

// GET /api/appointments (Requires Authentication — strict role/owner scoping)
router.get('/', verifyToken, (req, res) => {
  const { doctorId, patientId, patientPhone,
      patientEmail, patientName, date } = req.query;
  const role = (req.user?.role || '').toUpperCase();
  const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
  const isDoctorStaff = role === 'DOCTOR' || role === 'PRATICIEN' || role === 'SECRETAIRE' || role === 'SECRETARY';
  let list = db.get('appointments');

  // Strict row-level isolation by caller role (IDOR protection: never let a doctor read another cabinet)
  if (!isAdmin) {
    if (isDoctorStaff) {
      const ownDocId = req.user.doctorId;
      if (doctorId && ownDocId && String(doctorId) !== String(ownDocId)) {
        return res.status(403).json({
          success: false,
          error: 'TENANT_ACCESS_DENIED',
          message: 'Accès interdit : vous ne pouvez consulter que les rendez-vous de votre propre cabinet.'
        });
      }
      const targetDocId = ownDocId || doctorId;
      if (targetDocId) {
        list = list.filter(a => a.doctorId === targetDocId || a.doctor_id === targetDocId || (targetDocId === 'doc-1' && !a.doctorId && !a.doctor_id));
      } else {
        list = [];
      }
    } else {
      // Patient can ONLY see their own appointments (strict UUID isolation; exact 8-digit phone only for unlinked guest bookings)
      const extractLocal8 = (raw) => {
        const digits = String(raw || '').replace(/[^0-9]/g, '');
        const local8 = digits.startsWith('216') ? digits.slice(3) : digits;
        if (local8.length !== 8) return '';
        if (/^(\d)\1{7}$/.test(local8) || local8 === '12345678') return '';
        return local8;
      };
      const ownLocal8 = extractLocal8(req.user.phone);
      list = list.filter(a => {
        if (a.patientId === req.user.uuid || a.bookerId === req.user.uuid) return true;
        if (!a.patientId && !a.bookerId && ownLocal8) {
          const aptLocal8 = extractLocal8(a.patientPhone);
          if (aptLocal8 && aptLocal8 === ownLocal8) return true;
        }
        return false;
      });
    }
  }

  // Ensure every appointment has a valid and accurate dateIso (self-heals any drifted dates)
  let hasDateChanges = false;
  list = list.map(a => {
    const computedIso = normalizeAppointmentDate(a.date, a.createdAt || a.created_at);
    if (!a.dateIso || !/^\d{4}-\d{2}-\d{2}$/.test(String(a.dateIso).trim())) {
      a.dateIso = computedIso;
      hasDateChanges = true;
    } else if (computedIso && computedIso !== a.dateIso) {
      const lower = String(a.date || '').toLowerCase();
      const hasExplicitDate = /\d{1,2}/.test(lower) || lower.includes('aujourd') || lower.includes('demain') || lower.includes('hier') || lower.includes('اليوم');
      if (hasExplicitDate) {
        a.dateIso = computedIso;
        hasDateChanges = true;
      }
    }
    return a;
  });
  if (hasDateChanges) {
    db.save();
  }

  if (doctorId) {
    list = list.filter(a =>
      a.doctorId === doctorId ||
      a.doctor_id === doctorId ||
      (doctorId === 'doc-1' && (
        !a.doctorId ||
        a.doctorId === 'doc-1' ||
        a.doctorName?.includes('Ben Ali') ||
        a.doctorName?.includes('Selim') ||
        a.doctor?.includes('Ben Ali') ||
        a.doctor?.includes('Selim')
      ))
    );
  }
  if (patientId) {
    list = list.filter(a => a.patientId === patientId || a.bookerId === patientId);
  }
  if (patientPhone) {
    const cleanP = patientPhone.replace(/[\s+]/g, '');
    list = list.filter(a => a.patientPhone && a.patientPhone.replace(/[\s+]/g, '').includes(cleanP));
  }
  if (patientName) {
    const cleanN = patientName.toLowerCase().trim();
    list = list.filter(a => a.patientName && a.patientName.toLowerCase().includes(cleanN));
  }
  if (date) {
    const targetIso = normalizeAppointmentDate(date);
    list = list.filter(a => a.dateIso === targetIso || a.date === date);
  }

  res.json({
    success: true,
    count: list.length,
    data: list
  });
});

// POST /api/appointments - Book appointment (Race-Condition Safe: Slot Mutex + PG Unique Index + Idempotency)
router.post('/', optionalToken, async (req, res) => {
  try {
    const idempotencyKey = req.headers['idempotency-key'] || req.body?.idempotencyKey || null;
    const cachedIdempotent = getIdempotentResponse(idempotencyKey);
    if (cachedIdempotent) {
      return res.status(cachedIdempotent.status).json(cachedIdempotent.body);
    }

    let cleanDate = (req.body.date || 'Aujourd\'hui').trim();
    let cleanTime = (req.body.time || req.body.slotTime || '10:00').trim();

    if (cleanDate.includes(' à ')) {
      const parts = cleanDate.split(' à ');
      cleanDate = parts[0].trim();
      if (!req.body.time && parts[1]) cleanTime = parts[1].trim();
    }

    cleanTime = cleanTime.replace('h', ':');
    if (/^\d:\d\d$/.test(cleanTime)) cleanTime = '0' + cleanTime;

    const {
      doctorId,
      doctorName,
      specialty,
      patientName = 'Anonyme',
      patientPhone = '+216 20 000 000',
      patientEmail: reqPatientEmail,
      email: reqFallbackEmail,
      type = 'PRESENTIEL',
      fee = '70 TND',
      motif = 'Consultation de suivi',
      bookedFor = 'self',
      relative = false,
      relation = 'SELF',
      bookerName = null,
      bookerId = null
    } = req.body;

    const date = cleanDate;
    const time = cleanTime;
    const dateIso = req.body.dateIso || normalizeAppointmentDate(cleanDate);
    const patientEmail = (reqPatientEmail || reqFallbackEmail || (req.user && req.user.email) || 'rejabchohra@gmail.com').toLowerCase().trim();

    if (!doctorId && !doctorName) {
      return res.status(400).json({ success: false, message: 'Identifiant du médecin ou nom requis.' });
    }

    const isPointage = req.body.source === 'POINTAGE_COMPTOIR' || req.body.isWalkIn === true || req.body.status === 'EN_ATTENTE';
    const slotKey = isPointage
      ? `walkin::${doctorId || doctorName}::${Date.now()}`
      : buildSlotKey(doctorId || doctorName, dateIso, time);

    const lockResult = await withSlotLock(slotKey, async () => {
      // Re-check idempotency inside lock in case an identical retry arrived concurrently
      const lockedCached = getIdempotentResponse(idempotencyKey);
      if (lockedCached) {
        return { earlyResponse: lockedCached };
      }

      if (!isPointage) {
        // Past Time Check: do not allow booking for a time that has already passed
        const now = new Date();
        const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        if (dateIso && dateIso < todayIso) {
          return {
            earlyResponse: {
              status: 400,
              body: { success: false, message: 'Impossible de réserver un créneau dans le passé.' }
            }
          };
        }
        if (dateIso && dateIso === todayIso) {
          const currentMinutes = now.getHours() * 60 + now.getMinutes();
          const parts = time.replace('h', ':').split(':');
          const timeMinutes = parseInt(parts[0], 10) * 60 + parseInt(parts[1] || '0', 10);
          if (timeMinutes <= currentMinutes) {
            return {
              earlyResponse: {
                status: 400,
                body: {
                  success: false,
                  message: 'Ce créneau horaire est déjà passé pour aujourd\'hui. Veuillez choisir un créneau ultérieur.'
                }
              }
            };
          }
        }

        // Anti-Conflict Check inside per-slot mutex
        const conflict = db.findOne('appointments', a => {
          const isSameDoctor = (a.doctorId === doctorId || a.doctorName === doctorName || (doctorId === 'doc-1' && (!a.doctorId || a.doctorId === 'doc-1')));
          if (!isSameDoctor) return false;
          const aIso = a.dateIso || normalizeAppointmentDate(a.date);
          const isSameDate = (aIso === dateIso || a.date === date);
          let aTime = (a.time || '').trim().replace('h', ':');
          if (/^\d:\d\d$/.test(aTime)) aTime = '0' + aTime;
          const isSameTime = (aTime === time || a.time === time);
          return isSameDate && isSameTime && a.status !== 'CANCELLED' && a.status !== 'ANNULE';
        });

        if (conflict) {
          if (conflict.status === 'BLOCKED') {
            return {
              earlyResponse: {
                status: 409,
                body: {
                  success: false,
                  conflict: true,
                  message: `Le créneau horaire ${time} (${date}) a été bloqué par le médecin (${conflict.patientName || 'Indisponible'}) et n'est pas réservable.`
                }
              }
            };
          }
          return {
            earlyResponse: {
              status: 409,
              body: {
                success: false,
                conflict: true,
                message: `Le créneau horaire ${time} (${date}) est déjà réservé par un autre patient. Veuillez choisir un autre créneau.`,
                messageAr: `الموعد ${time} (${date}) محجوز مسبقاً من طرف مريض آخر. يرجى اختيار موعد آخر.`
              }
            }
          };
        }
      }

      const targetDateIso = dateIso || (date ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10));
      const { nextRank, ticketStr } = allocateDailyTicket(db, doctorId || 'doc-1', doctorName, targetDateIso);

      // SECURITY: the consultation price is ALWAYS taken from the doctor's record on the server.
      const feeDoctor = db.findOne('doctors', d => (doctorId && (d.id === doctorId || d.uuid === doctorId)) || (!doctorId && doctorName && d.name === doctorName));
      const feeDigits = parseInt(String(feeDoctor?.fee ?? '70').replace(/\D/g, ''), 10);
      const authoritativeFee = `${(feeDigits >= 0 && feeDigits <= 1000) ? feeDigits : 70} TND`;

      const CLIENT_ALLOWED_STATUS = ['NOT_ON_CABINET', 'EN_ATTENTE', 'CONFIRMED'];
      const safeStatus = CLIENT_ALLOWED_STATUS.includes(req.body.status)
        ? normalizeAppointmentStatus(req.body.status)
        : null;
      const initialStatus = safeStatus || (isPointage ? APPOINTMENT_STATUS.EN_ATTENTE : APPOINTMENT_STATUS.NOT_ON_CABINET);
      const nowIso = new Date().toISOString();

      const newAppointment = {
        id: req.body.id || `apt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        patientId: req.user ? req.user.uuid : (req.body.patientId || `usr-guest-${Date.now()}`),
        bookerId: bookerId || (req.user ? req.user.uuid : (req.body.patientId || null)),
        bookerName: bookerName || (req.user ? req.user.name : null),
        bookedFor: bookedFor || 'self',
        relative: Boolean(relative),
        relation: relation || 'SELF',
        patientName,
        patientPhone,
        doctorId: doctorId || 'doc-1',
        doctorName: doctorName || 'Dr. Selim Ben Ali',
        specialty: specialty || 'Cardiologie',
        date,
        dateIso: targetDateIso,
        time,
        type,
        fee: authoritativeFee,
        motif,
        source: req.body.source || (isPointage ? 'POINTAGE_COMPTOIR' : 'ONLINE'),
        ticketNumber: req.body.ticketNumber || ticketStr,
        queuePosition: nextRank,
        checkedInAt: initialStatus === APPOINTMENT_STATUS.EN_ATTENTE ? nowIso : null,
        calledAt: null,
        completedAt: null,
        status: initialStatus,
        stage: statusToLegacyStage(initialStatus),
        createdAt: nowIso
      };

      try {
        await db.insertAppointmentAtomic(newAppointment);
      } catch (insertErr) {
        if (insertErr && insertErr.code === 'SLOT_CONFLICT') {
          return {
            earlyResponse: {
              status: 409,
              body: {
                success: false,
                conflict: true,
                message: `Le créneau horaire ${time} (${date}) vient d'être réservé par un autre patient. Veuillez choisir un autre créneau.`,
                messageAr: `تم حجز الموعد ${time} (${date}) للتو من طرف مريض آخر. يرجى اختيار موعد آخر.`
              }
            }
          };
        }
        throw insertErr;
      }

      const queueEntry = toQueueProjection(newAppointment);

      const responseBody = {
        success: true,
        message: 'Rendez-vous réservé avec succès !',
        data: newAppointment,
        queueEntry
      };
      setIdempotentResponse(idempotencyKey, 201, responseBody);

      return { newAppointment, queueEntry, responseBody };
    });

    if (lockResult.earlyResponse) {
      return res.status(lockResult.earlyResponse.status).json(lockResult.earlyResponse.body);
    }

    const { newAppointment, queueEntry } = lockResult;

    // Broadcast WebSocket event if io is attached (including PII-free live slot update)
    const io = req.app.get('io');
    if (io) {
      emitSlotUpdate(io, {
        doctorId: newAppointment.doctorId,
        dateIso: newAppointment.dateIso,
        time: newAppointment.time,
        status: 'BOOKED'
      });
      io.emit('queue:updated', { doctorId: newAppointment.doctorId, delayMinutes: db.get('delayMinutes') });
      if (newAppointment.doctorId) {
        io.to(`doctor:${newAppointment.doctorId}`).to(`cabinet:${newAppointment.doctorId}`).to('admin').emit('appointment:new', newAppointment);
      }
      const newAptPid = newAppointment.patientId || newAppointment.bookerId;
      if (newAptPid) {
        io.to(`patient:${newAptPid}`).emit('appointment:new', newAppointment);
      }
    }

    // Specialized notification for Patient
    broadcastNotification(io, {
      space: 'patient',
      patientId: newAppointment.patientId || newAppointment.bookerId || null,
      patientName: newAppointment.patientName,
      doctorId: newAppointment.doctorId,
      doctorName: newAppointment.doctorName,
      icon: '📅',
      title: 'Rendez-vous Confirmé',
      message: `Votre RDV chez ${newAppointment.doctorName} (${newAppointment.specialty}) est confirmé pour ${newAppointment.date} à ${newAppointment.time}.`,
      category: 'rdv',
      actionUrl: '/patient/dashboard'
    });

    // Specialized notification for Doctor
    broadcastNotification(io, {
      space: 'doctor',
      doctorId: newAppointment.doctorId,
      doctorName: newAppointment.doctorName,
      patientId: newAppointment.patientId,
      patientName: newAppointment.patientName,
      icon: '👤',
      title: 'Nouveau Rendez-vous Patient',
      message: `${newAppointment.patientName} a réservé pour ${newAppointment.date} à ${newAppointment.time}.`,
      category: 'patient',
      actionUrl: '../Doctors_pages/doctor-dashboard.html'
    });

    // Specialized notification for Secretary
    broadcastNotification(io, {
      space: 'secretaire',
      doctorId: newAppointment.doctorId,
      doctorName: newAppointment.doctorName,
      icon: '📅',
      title: 'Nouveau RDV sur Planning',
      message: `${newAppointment.patientName} (${newAppointment.time}) - ${newAppointment.doctorName}`,
      category: 'patient',
      actionUrl: '../Doctors_pages/doctor-dashboard.html?tab=agenda'
    });

    // Find doctor profile for address, phone & email
    const doctorObj = db.findOne('doctors', d => d.id === newAppointment.doctorId || d.uuid === newAppointment.doctorId || d.name === newAppointment.doctorName);

    // Automated Official Email Dispatching (Patient confirmation & Doctor notification)
    try {
      let doctorEmail = (doctorObj && doctorObj.email) || null;
      if (!doctorEmail && newAppointment.doctorId) {
        const docUser = db.findOne('users', u => u.uuid === newAppointment.doctorId || u.doctorId === newAppointment.doctorId || (doctorObj && u.uuid === doctorObj.userId));
        if (docUser) doctorEmail = docUser.email;
      }

      const rawOrigin = req.headers.origin || '';
      const safeHostUrl = (rawOrigin && !rawOrigin.includes('localhost') && !rawOrigin.includes('127.0.0.1'))
        ? rawOrigin
        : (process.env.CLIENT_URL || 'https://maw3edi.com');

      // 1. Send automatic confirmation to patient
      if (patientEmail) {
        EmailService.sendAppointmentConfirmationEmail({
          appointment: newAppointment,
          patientEmail,
          doctor: doctorObj,
          hostUrl: safeHostUrl
        }).then(resEmail => {
          console.log(`[Appointments] ✉️ Confirmation email automatically dispatched to patient ${patientEmail} (Status: ${resEmail?.emailRecord?.status || 'OK'})`);
        }).catch(err => {
          console.error('[Appointments] ❌ Automatic patient email dispatch error:', err.message);
        });
      }

      // 2. Send notification to doctor if email is known
      if (doctorEmail) {
        EmailService.sendDoctorNewAppointmentNotificationEmail({
          appointment: newAppointment,
          doctorEmail,
          doctorName: newAppointment.doctorName,
          hostUrl: safeHostUrl
        }).then(resDoc => {
          console.log(`[Appointments] ✉️ Notification email automatically dispatched to doctor ${doctorEmail}`);
        }).catch(err => {
          console.error('[Appointments] ❌ Doctor email dispatch error:', err.message);
        });
      }
    } catch (emailErr) {
      console.warn('[Appointments] ⚠️ Automatic email trigger exception (non-fatal):', emailErr.message);
    }

    // Automated Real-Time SMS & WhatsApp Confirmation Dispatching
    try {
      if (!db.data.communications) {
        db.data.communications = [];
      }
      const isArabicBooking = /[\u0600-\u06FF]/.test(newAppointment.date) || /[\u0600-\u06FF]/.test(newAppointment.patientName);
      const cleanPhone = (newAppointment.patientPhone || '').replace(/[^0-9]/g, '');
      const carrier = cleanPhone.startsWith('2169') || cleanPhone.startsWith('9')
        ? 'Tunisie Telecom SMS Gateway'
        : (cleanPhone.startsWith('2162') || cleanPhone.startsWith('2')
          ? 'Ooredoo SMS Gateway'
          : 'Orange Tunisie SMS Gateway');

      // 1. Confirmation SMS Record
      const smsMessage = isArabicBooking
        ? `مرحباً ${newAppointment.patientName}، تم تأكيد موعدك بنجاح مع ${newAppointment.doctorName} ليوم ${newAppointment.date} على الساعة ${newAppointment.time}. التذكرة: ${newAppointment.ticketNumber}. شكراً لاختياركم SahaTN.`
        : `Bonjour ${newAppointment.patientName}, votre rendez-vous avec ${newAppointment.doctorName} est confirmé pour le ${newAppointment.date} à ${newAppointment.time}. Ticket: ${newAppointment.ticketNumber}. SahaTN`;

      const smsRecord = {
        id: `comm-sms-${Date.now()}`,
        channel: 'sms',
        direction: 'OUTBOUND',
        senderType: 'DOCTOR',
        doctorId: newAppointment.doctorId,
        doctorName: newAppointment.doctorName,
        doctorSpecialty: newAppointment.specialty,
        patientId: newAppointment.patientId,
        recipientName: newAppointment.patientName,
        recipientPhone: newAppointment.patientPhone,
        message: smsMessage,
        template: 'confirmation_rdv',
        lang: isArabicBooking ? 'ar' : 'fr',
        status: 'DELIVRE',
        carrier,
        networkLatencyMs: Math.floor(110 + Math.random() * 60),
        sentAt: new Date().toISOString(),
        deliveredAt: new Date(Date.now() + 250).toISOString(),
        readAt: null
      };

      // 2. WhatsApp Notification Record
      const waMessage = isArabicBooking
        ? `مرحباً ${newAppointment.patientName} 🩺،\nتم تأكيد موعدك الطبي مع ${newAppointment.doctorName} (${newAppointment.specialty}).\n📅 الموعد: ${newAppointment.date} على الساعة ${newAppointment.time}\n🎫 التذكرة: ${newAppointment.ticketNumber}\n📍 العنوان: شارع الهادي نويرة، النصر 2، تونس`
        : `Bonjour ${newAppointment.patientName} 🩺,\nVotre rendez-vous médical avec ${newAppointment.doctorName} (${newAppointment.specialty}) est confirmé.\n📅 Date: ${newAppointment.date} à ${newAppointment.time}\n🎫 Ticket: ${newAppointment.ticketNumber}\n📍 Cabinet SahaTN Ennasr 2`;

      const waRecord = {
        id: `comm-wa-${Date.now() + 1}`,
        channel: 'whatsapp',
        direction: 'OUTBOUND',
        senderType: 'DOCTOR',
        doctorId: newAppointment.doctorId,
        doctorName: newAppointment.doctorName,
        doctorSpecialty: newAppointment.specialty,
        patientId: newAppointment.patientId,
        recipientName: newAppointment.patientName,
        recipientPhone: newAppointment.patientPhone,
        message: waMessage,
        template: 'confirm_gps',
        lang: isArabicBooking ? 'ar' : 'fr',
        status: 'DELIVRE',
        carrier: 'WhatsApp Business Cloud API',
        networkLatencyMs: Math.floor(80 + Math.random() * 40),
        sentAt: new Date(Date.now() + 100).toISOString(),
        deliveredAt: new Date(Date.now() + 300).toISOString(),
        readAt: null
      };

      db.data.communications.unshift(smsRecord);
      db.data.communications.unshift(waRecord);
      db.save();

      // Dispatch REAL WhatsApp Message to Patient's Physical Mobile Phone
      WhatsAppService.sendAppointmentConfirmationToPatient({
        patientName: newAppointment.patientName,
        patientPhone: newAppointment.patientPhone,
        doctorName: newAppointment.doctorName,
        doctorSpecialty: newAppointment.specialty,
        date: newAppointment.date,
        time: newAppointment.time,
        ticketNumber: newAppointment.ticketNumber,
        address: (doctorObj && doctorObj.address) || 'Cabinet Médical, Tunisie'
      }).catch(e => console.warn('[Appointments] Patient WhatsApp mobile dispatch error:', e.message));

      // Dispatch REAL WhatsApp Notification to Doctor's Physical Mobile Phone
      const doctorPhone = (doctorObj && doctorObj.phone) || null;
      if (doctorPhone) {
        WhatsAppService.sendAppointmentNotificationToDoctor({
          doctorName: newAppointment.doctorName,
          doctorPhone: doctorPhone,
          patientName: newAppointment.patientName,
          patientPhone: newAppointment.patientPhone,
          date: newAppointment.date,
          time: newAppointment.time,
          ticketNumber: newAppointment.ticketNumber,
          type: newAppointment.type
        }).catch(e => console.warn('[Appointments] Doctor WhatsApp mobile dispatch error:', e.message));
      }

      // Emit real-time communication events via Socket.io
      if (io) {
        io.emit('communication:sent', smsRecord);
        io.emit('communication:sent', waRecord);
        if (newAppointment.doctorId) {
          io.to(`doctor:${newAppointment.doctorId}`).to(`cabinet:${newAppointment.doctorId}`).to('admin').emit('communication:sent', smsRecord);
          io.to(`doctor:${newAppointment.doctorId}`).to(`cabinet:${newAppointment.doctorId}`).to('admin').emit('communication:sent', waRecord);
        }
      }
      console.log(`[Appointments] 📱 Real-time SMS & WhatsApp dispatched for ${newAppointment.patientName} (${newAppointment.time})`);
    } catch (commErr) {
      console.warn('[Appointments] ⚠️ Automatic SMS/WhatsApp comm error:', commErr.message);
    }

    res.status(201).json({
      success: true,
      message: 'Rendez-vous réservé avec succès !',
      data: newAppointment,
      queueEntry
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur lors de la réservation: ' + err.message });
  }
});

// GET /api/appointments/schedule/:doctorId - Fetch doctor's weekly work schedule
router.get('/schedule/:doctorId', (req, res) => {
  try {
    const doctorId = String(req.params.doctorId || '').trim();
    if (!doctorId) {
      return res.status(400).json({ success: false, message: 'Identifiant médecin requis.' });
    }
    const schedule = db.getDoctorSchedule(doctorId);
    res.json({ success: true, doctorId, schedule });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT /api/appointments/schedule/:doctorId - Update doctor's weekly work schedule (Staff only)
router.put('/schedule/:doctorId', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), (req, res) => {
  try {
    const requestedDoctorId = String(req.params.doctorId || '').trim();
    const role = (req.user?.role || '').toUpperCase();
    const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
    const userDoctorId = req.user?.doctorId || req.user?.doctor_id || null;
    if (!isAdmin && userDoctorId && requestedDoctorId && String(userDoctorId) !== requestedDoctorId) {
      return res.status(403).json({ success: false, message: 'Accès interdit : vous ne pouvez modifier que votre propre planning.' });
    }
    const doctorId = isAdmin ? (requestedDoctorId || userDoctorId) : (userDoctorId || requestedDoctorId);
    if (!doctorId) {
      return res.status(400).json({ success: false, message: 'Identifiant médecin requis.' });
    }
    const schedulePayload = { ...req.body };

    // Server-side validation of working hours logic (morning 06:00-12:00 start, coherent lunch & afternoon)
    if (schedulePayload.days && typeof schedulePayload.days === 'object') {
      const toMin = (t) => {
        if (!t || typeof t !== 'string' || !/^\d{2}:\d{2}$/.test(t.trim())) return null;
        const [h, m] = t.trim().split(':').map(Number);
        return (h >= 0 && h <= 23 && m >= 0 && m <= 59) ? h * 60 + m : null;
      };
      for (const [dayKey, d] of Object.entries(schedulePayload.days)) {
        if (!d || !d.isOpen) continue;
        const hasPause = Boolean(d.pauseStart && d.pauseEnd);
        const hasAprem = Boolean(d.apremStart && d.apremEnd);
        const mStart = toMin(d.matinStart);
        const mEnd = toMin(d.matinEnd);
        if (mStart === null || mEnd === null || mStart < 360 || mStart > 720 || mEnd <= mStart + 29 || mEnd > (hasAprem ? 840 : 960)) {
          return res.status(400).json({ success: false, message: `Horaires matin invalides pour ${dayKey} (début 06:00–12:00, fin > début).` });
        }
        const pStart = hasPause ? toMin(d.pauseStart) : null;
        const pEnd = hasPause ? toMin(d.pauseEnd) : null;
        if (hasPause && (pStart === null || pEnd === null || pStart < 660 || pStart < mEnd || pEnd <= pStart || pEnd > 990)) {
          return res.status(400).json({ success: false, message: `Pause déjeuner invalide pour ${dayKey}.` });
        }
        const aStart = hasAprem ? toMin(d.apremStart) : null;
        const aEnd = hasAprem ? toMin(d.apremEnd) : null;
        if (hasAprem && (aStart === null || aEnd === null || aStart < 720 || aStart > 1140 || aStart < mEnd || (pEnd !== null && aStart < pEnd) || aEnd <= aStart + 29 || aEnd > 1320)) {
          return res.status(400).json({ success: false, message: `Horaires après-midi invalides pour ${dayKey}.` });
        }
      }
    }

    if (schedulePayload.leave) {
      if (schedulePayload.leave.start) schedulePayload.leave.start = normalizeAppointmentDate(schedulePayload.leave.start);
      if (schedulePayload.leave.end) schedulePayload.leave.end = normalizeAppointmentDate(schedulePayload.leave.end);
    }
    if (Array.isArray(schedulePayload.leaves)) {
      schedulePayload.leaves = schedulePayload.leaves.map(l => ({
        ...l,
        start: normalizeAppointmentDate(l.start),
        end: normalizeAppointmentDate(l.end)
      }));
    }

    const updatedSchedule = db.saveDoctorSchedule(doctorId, schedulePayload);
    if (typeof global.__invalidateDoctorsCache === 'function') {
      global.__invalidateDoctorsCache();
    }
    const io = req.app.get('io');
    if (io) {
      io.emit('schedule:updated', { doctorId, schedule: updatedSchedule });
    }
    res.json({
      success: true,
      message: 'Grille des horaires et disponibilités du médecin enregistrée.',
      schedule: updatedSchedule
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/appointments/blocked-slots/:doctorId - List all blocked slots for doctor
router.get('/blocked-slots/:doctorId', (req, res) => {
  try {
    const doctorId = req.params.doctorId || 'doc-1';
    const blocked = db.filter('appointments', a =>
      (a.doctorId === doctorId || (doctorId === 'doc-1' && (!a.doctorId || a.doctorId === 'doc-1'))) &&
      a.status === 'BLOCKED'
    );
    res.json({ success: true, count: blocked.length, data: blocked });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/appointments/available-slots/:doctorId - Calculate dynamic slots based on schedule & appointments
router.get('/available-slots/:doctorId', (req, res) => {
  try {
    const doctorId = req.params.doctorId || 'doc-1';
    const schedule = db.getDoctorSchedule(doctorId);
    const dateInput = req.query.date || req.query.dateIso || new Date();
    const dateIso = normalizeAppointmentDate(dateInput);

    const appointments = db.filter('appointments', a => {
      const isSameDoc = (a.doctorId === doctorId || (doctorId === 'doc-1' && (!a.doctorId || a.doctorId === 'doc-1')));
      if (!isSameDoc) return false;
      const aIso = a.dateIso || normalizeAppointmentDate(a.date);
      return aIso === dateIso && a.status !== 'CANCELLED';
    });

    const result = calculateAvailableSlots(schedule, appointments, dateIso);
    res.json({
      success: true,
      doctorId,
      ...result
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/appointments/available-slots-batch/:doctorId?dates=YYYY-MM-DD,...
// Single-pass batch endpoint (eliminates N+1 per-day HTTP fan-out under high concurrency)
router.get('/available-slots-batch/:doctorId', (req, res) => {
  try {
    const doctorId = req.params.doctorId || 'doc-1';
    const schedule = db.getDoctorSchedule(doctorId);
    const rawDates = String(req.query.dates || '')
      .split(',')
      .map(d => d.trim())
      .filter(Boolean)
      .slice(0, 35);

    if (rawDates.length === 0) {
      rawDates.push(normalizeAppointmentDate(new Date()));
    }

    const normalizedDates = rawDates.map(d => normalizeAppointmentDate(d));
    const dateSet = new Set(normalizedDates);

    // Single O(N) pass over appointments grouped by dateIso
    const byDate = new Map();
    const allAppointments = db.get('appointments') || [];
    for (let i = 0; i < allAppointments.length; i++) {
      const a = allAppointments[i];
      if (!a || a.status === 'CANCELLED') continue;
      const isSameDoc = (a.doctorId === doctorId || (doctorId === 'doc-1' && (!a.doctorId || a.doctorId === 'doc-1')));
      if (!isSameDoc) continue;
      const aIso = a.dateIso || normalizeAppointmentDate(a.date);
      if (!dateSet.has(aIso)) continue;
      let bucket = byDate.get(aIso);
      if (!bucket) {
        bucket = [];
        byDate.set(aIso, bucket);
      }
      bucket.push(a);
    }

    const days = {};
    for (const iso of normalizedDates) {
      days[iso] = calculateAvailableSlots(schedule, byDate.get(iso) || [], iso);
    }

    res.json({
      success: true,
      doctorId,
      schedule,
      days
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/appointments/block - Block a slot for emergency or doctor unavailability (Staff only)
router.post('/block', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  try {
    let {
      doctorId = 'doc-1',
      doctorName = 'Dr. Selim Ben Ali',
      date = 'Aujourd\'hui',
      dateIso,
      time = '11:00',
      reason = 'Bloqué Urgence Médicale'
    } = req.body;

    let cleanTime = (time || '11:00').trim().replace('h', ':');
    if (/^\d:\d\d$/.test(cleanTime)) cleanTime = '0' + cleanTime;
    const targetIso = dateIso || normalizeAppointmentDate(date);
    const slotKey = buildSlotKey(doctorId, targetIso, cleanTime);

    const blockResult = await withSlotLock(slotKey, async () => {
      const existing = db.findOne('appointments', a => {
        const isSameDoc = (a.doctorId === doctorId || a.doctorName === doctorName || (doctorId === 'doc-1' && (!a.doctorId || a.doctorId === 'doc-1')));
        if (!isSameDoc) return false;
        const aIso = a.dateIso || normalizeAppointmentDate(a.date);
        const isSameDate = (aIso === targetIso || a.date === date);
        let aTime = (a.time || '').trim().replace('h', ':');
        if (/^\d:\d\d$/.test(aTime)) aTime = '0' + aTime;
        return isSameDate && aTime === cleanTime && a.status !== 'CANCELLED';
      });

      if (existing) {
        if (existing.status === 'BLOCKED') {
          return { early: { status: 200, body: { success: true, message: 'Ce créneau est déjà bloqué.', data: existing } } };
        }
        return {
          early: {
            status: 409,
            body: {
              success: false,
              message: `Le créneau ${cleanTime} (${date}) est déjà réservé par un patient (${existing.patientName}).`,
              messageAr: `الموعد ${cleanTime} (${date}) محجوز مسبقاً من طرف مريض (${existing.patientName}).`
            }
          }
        };
      }

      const blockedApt = {
        id: `apt-block-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        patientId: 'sys-blocked',
        patientName: reason,
        patientPhone: '—',
        doctorId,
        doctorName,
        specialty: 'Cabinet',
        date,
        dateIso: targetIso,
        time: cleanTime,
        type: 'BLOQUE',
        fee: '0 TND',
        ticketNumber: '—',
        status: 'BLOCKED',
        createdAt: new Date().toISOString()
      };

      try {
        await db.insertAppointmentAtomic(blockedApt);
      } catch (err) {
        if (err && err.code === 'SLOT_CONFLICT') {
          return {
            early: {
              status: 409,
              body: {
                success: false,
                message: `Le créneau ${cleanTime} (${date}) vient d'être réservé par un patient.`,
                messageAr: `تم حجز الموعد ${cleanTime} (${date}) للتو من طرف مريض.`
              }
            }
          };
        }
        throw err;
      }

      return { blockedApt };
    });

    if (blockResult.early) {
      return res.status(blockResult.early.status).json(blockResult.early.body);
    }

    const { blockedApt } = blockResult;

    const io = req.app.get('io');
    if (io) {
      emitSlotUpdate(io, { doctorId, dateIso: targetIso, time: cleanTime, status: 'BLOCKED' });
      io.emit('appointment:new', blockedApt);
      io.emit('slot:blocked', {
        id: blockedApt.id,
        doctorId,
        doctorName,
        date,
        dateIso: targetIso,
        time: cleanTime,
        reason
      });
    }

    res.status(201).json({
      success: true,
      message: `Créneau de ${cleanTime} bloqué avec succès (${reason}). Il n'apparaît plus pour les patients.`,
      data: blockedApt
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/appointments/:id/status - Clean 4-state cabinet transition (+ ANNULE)
router.patch('/:id/status', verifyToken, (req, res) => {
  try {
    const callerIsStaff = isStaffCaller(req);
    const requestedStatus = normalizeAppointmentStatus(req.body?.status || req.body?.stage);
    if (!callerIsStaff && requestedStatus !== APPOINTMENT_STATUS.ANNULE) {
      return res.status(403).json({ success: false, message: "Accès réservé au praticien ou au secrétariat." });
    }
    const apt = db.findOne('appointments', (a) => a.id === req.params.id);
    if (!apt) {
      return res.status(404).json({ success: false, message: 'Rendez-vous introuvable.' });
    }
    const callerRole = (req.user?.role || '').toUpperCase();
    const callerUid = req.user?.uuid;
    if (!callerIsStaff && apt.patientId !== callerUid && apt.bookerId !== callerUid) {
      return res.status(403).json({ success: false, error: 'IDOR_ACCESS_DENIED', message: 'Vous ne pouvez modifier que vos propres rendez-vous.' });
    }
    if (callerIsStaff && ['DOCTOR', 'PRATICIEN', 'SECRETARY', 'SECRETAIRE'].includes(callerRole) && req.user?.doctorId && apt.doctorId && String(apt.doctorId) !== String(req.user.doctorId)) {
      return res.status(403).json({ success: false, error: 'TENANT_ACCESS_DENIED', message: 'Ce rendez-vous appartient à un autre cabinet.' });
    }

    const nowIso = new Date().toISOString();
    const updates = {
      status: requestedStatus,
      stage: statusToLegacyStage(requestedStatus)
    };
    if (requestedStatus === APPOINTMENT_STATUS.EN_ATTENTE) {
      updates.checkedInAt = apt.checkedInAt || nowIso;
    } else if (requestedStatus === APPOINTMENT_STATUS.EN_BUREAU) {
      updates.calledAt = nowIso;
      updates.callTime = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    } else if (requestedStatus === APPOINTMENT_STATUS.TERMINE) {
      updates.completedAt = nowIso;
    } else if (requestedStatus === APPOINTMENT_STATUS.ANNULE) {
      updates.cancelledAt = nowIso;
      updates.cancelledBy = callerIsStaff ? (req.user?.role || 'DOCTOR') : 'PATIENT';
    }

    db.update('appointments', (a) => a.id === apt.id, updates);
    const updated = toQueueProjection(db.findOne('appointments', (a) => a.id === apt.id));

    const io = req.app.get('io');
    if (io) {
      if (requestedStatus === APPOINTMENT_STATUS.ANNULE && apt.doctorId && apt.time) {
        emitSlotUpdate(io, {
          doctorId: apt.doctorId,
          dateIso: apt.dateIso || normalizeAppointmentDate(apt.date),
          time: apt.time,
          status: 'FREED'
        });
      }
      if (apt.doctorId) {
        io.to(`doctor:${apt.doctorId}`).to(`cabinet:${apt.doctorId}`).to('admin').emit('appointment:updated', { id: apt.id, updates });
      }
      const updPid = apt.patientId || apt.bookerId;
      if (updPid) {
        io.to(`patient:${updPid}`).emit('appointment:updated', { id: apt.id, updates });
      }
      io.emit('queue:updated', { doctorId: apt.doctorId, delayMinutes: db.get('delayMinutes') });
    }

    return res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/appointments/:id - Update status (Requires authentication; staff-only except patient self-cancel)
router.patch('/:id', verifyToken, (req, res) => {
  try {
    const { status: rawStatus, stage: rawStage, notes, patientName, patient, doctorId } = req.body;
    const canonicalStatus = (rawStatus || rawStage) ? normalizeAppointmentStatus(rawStatus || rawStage) : undefined;
    const status = canonicalStatus;
    const callerIsStaff = isStaffCaller(req);
    if (!callerIsStaff && canonicalStatus !== APPOINTMENT_STATUS.ANNULE) {
      return res.status(403).json({ success: false, message: 'Accès réservé au praticien ou à l\'administrateur.' });
    }
    const targetId = req.params.id;
    const targetPatient = (patientName || patient || '').trim();

    // 1. Find appointment if exists (by id or by patientName fallback or by time & date)
    let apt = db.findOne('appointments', a => a.id === targetId);
    if (!apt && targetPatient) {
      const pTargetLower = targetPatient.toLowerCase();
      apt = db.findOne('appointments', a => 
        ((a.patientName || '').toLowerCase() === pTargetLower || (a.patient || '').toLowerCase() === pTargetLower) &&
        (a.status === 'IN_CONSULTATION' || a.stage === 'EN_CONSULTATION' || a.status === 'CONFIRMED' || a.status === 'OCCUPIED')
      ) || db.findOne('appointments', a => ((a.patientName || '').toLowerCase() === pTargetLower || (a.patient || '').toLowerCase() === pTargetLower));
    }
    const targetTime = req.body.time ? String(req.body.time).replace('h', ':').trim() : '';
    const targetDateIso = req.body.dateIso || req.body.date;
    if (!apt && targetTime) {
      const normTargetTime = targetTime.replace(/^0/, '');
      apt = db.findOne('appointments', a => {
        const aTime = (a.time || '').replace('h', ':').trim();
        const aTimeNorm = aTime.replace(/^0/, '');
        const timeMatch = (aTime === targetTime || aTimeNorm === normTargetTime);
        const dateMatch = !targetDateIso || a.dateIso === targetDateIso || a.date === targetDateIso;
        return timeMatch && dateMatch;
      });
    }

    // SECURITY (IDOR / tenant isolation): a patient may only touch their OWN appointment,
    // and a doctor/secretary may only touch appointments of THEIR OWN cabinet.
    {
      const callerRole = (req.user?.role || '').toUpperCase();
      const callerUid = req.user?.uuid;
      if (!callerIsStaff) {
        if (!apt || (apt.patientId !== callerUid && apt.bookerId !== callerUid)) {
          return res.status(403).json({ success: false, error: 'IDOR_ACCESS_DENIED', message: 'Vous ne pouvez modifier que vos propres rendez-vous.' });
        }
      } else if (apt && ['DOCTOR', 'PRATICIEN', 'SECRETARY', 'SECRETAIRE'].includes(callerRole) && req.user?.doctorId && apt.doctorId && apt.doctorId !== req.user.doctorId) {
        return res.status(403).json({ success: false, error: 'TENANT_ACCESS_DENIED', message: 'Ce rendez-vous appartient à un autre cabinet.' });
      }
    }

    const updates = {};
    const allowed = [
      'status', 'notes', 'total', 'fee', 'statut', 'completedAt', 'paid', 'paymentStatus',
      'amountPaid', 'remainingAmount', 'paymentDueDate', 'paymentHistory',
      'callTime', 'calledAt', 'billingDetails', 'baseFee', 'partPatient', 'partCnam', 'mode', 'cnam',
      'acte', 'extraActs', 'isFreeControl', 'motif', 'validatedBy'
    ];
    allowed.forEach(k => {
      if (req.body[k] !== undefined) updates[k] = req.body[k];
    });
    // SECURITY: non-staff callers (patients) can ONLY change the status to CANCELLED —
    // never fee / paid / paymentStatus / total / billingDetails.
    if (!callerIsStaff) {
      Object.keys(updates).forEach(k => { if (k !== 'status') delete updates[k]; });
    }

    if (status === 'IN_CONSULTATION') {
      updates.status = 'IN_CONSULTATION';
      updates.callTime = req.body.callTime || new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      updates.calledAt = req.body.calledAt || new Date().toISOString();
    }

    if (status === 'COMPLETED') {
      updates.status = 'COMPLETED';
      if (updates.total !== undefined && updates.total !== null && !Number.isNaN(Number(updates.total))) {
        const cleanTotal = Math.max(0, Math.round(Number(updates.total) * 100) / 100);
        updates.total = cleanTotal;
        updates.fee = `${cleanTotal} TND`;
      }
      const resolvedTotal = updates.total !== undefined ? Number(updates.total) : (Number(apt?.total) || 0);
      const isUnpaid = updates.paymentStatus === 'UNPAID' || updates.mode === 'Impayé';
      let resolvedPaid = isUnpaid ? 0 : resolvedTotal;
      if (!isUnpaid && updates.amountPaid !== undefined && updates.amountPaid !== null && !Number.isNaN(Number(updates.amountPaid))) {
        resolvedPaid = Math.max(0, Math.min(resolvedTotal, Math.round(Number(updates.amountPaid) * 100) / 100));
      }
      const resolvedRemaining = Math.max(0, Math.round((resolvedTotal - resolvedPaid) * 100) / 100);
      const resolvedPayStatus = isUnpaid
        ? 'UNPAID'
        : (resolvedRemaining > 0 && resolvedPaid > 0 ? 'PARTIAL' : 'PAID');
      updates.paymentStatus = resolvedPayStatus;
      updates.amountPaid = resolvedPaid;
      updates.remainingAmount = resolvedRemaining;
      updates.paid = resolvedPayStatus === 'PAID';
      updates.statut = updates.statut || (
        resolvedPayStatus === 'UNPAID'
          ? 'Terminée (Impayé)'
          : resolvedPayStatus === 'PARTIAL'
            ? `Paiement Partiel (${resolvedPaid}/${resolvedTotal} TND)`
            : 'Terminée & Réglée'
      );
      updates.completedAt = updates.completedAt || new Date().toISOString();

      // Assemble structured billingDetails JSON for MySQL persistence
      const existingBilling = (updates.billingDetails && typeof updates.billingDetails === 'object') ? updates.billingDetails : {};
      updates.billingDetails = {
        ...existingBilling,
        baseFee: updates.baseFee !== undefined ? Number(updates.baseFee) : existingBilling.baseFee,
        total: updates.total !== undefined ? updates.total : existingBilling.total,
        partPatient: updates.partPatient !== undefined ? Number(updates.partPatient) : existingBilling.partPatient,
        partCnam: updates.partCnam !== undefined ? Number(updates.partCnam) : existingBilling.partCnam,
        mode: updates.mode || existingBilling.mode || 'Espèces',
        cnam: updates.cnam !== undefined ? Boolean(updates.cnam) : existingBilling.cnam,
        acte: updates.acte || updates.motif || existingBilling.acte,
        extraActs: Array.isArray(updates.extraActs) ? updates.extraActs : (existingBilling.extraActs || []),
        isFreeControl: Boolean(updates.isFreeControl || existingBilling.isFreeControl),
        paymentStatus: updates.paymentStatus,
        amountPaid: updates.amountPaid,
        remainingAmount: updates.remainingAmount,
        paymentDueDate: updates.paymentDueDate || existingBilling.paymentDueDate || null,
        statut: updates.statut,
        paid: updates.paid,
        notes: updates.notes || existingBilling.notes || '',
        validatedBy: updates.validatedBy || existingBilling.validatedBy || req.user?.name || '',
        validatedRole: req.user?.role || existingBilling.validatedRole || 'DOCTOR',
        completedAt: updates.completedAt
      };
    }

    if (status === 'CANCELLED' && apt && apt.status !== 'BLOCKED') {
      const callerIsStaff = isStaffCaller(req);
      if (!callerIsStaff) {
        const aptDt = getAppointmentDateTime(apt);
        if (aptDt && (aptDt.getTime() - Date.now()) < CANCELLATION_MIN_HOURS * 60 * 60 * 1000) {
          return res.status(400).json({
            success: false,
            code: 'CANCELLATION_TOO_LATE',
            minHours: CANCELLATION_MIN_HOURS,
            message: `Annulation impossible à moins de ${CANCELLATION_MIN_HOURS} heures du rendez-vous. Veuillez contacter directement le cabinet du médecin.`,
            messageAr: `لا يمكن إلغاء الموعد قبل أقل من ${CANCELLATION_MIN_HOURS} ساعات من توقيته. يرجى الاتصال مباشرة بعيادة الطبيب.`
          });
        }
        if (apt.status !== 'CANCELLED') {
          notifyDoctorOfCancellation(apt, req);
        }
      }
      updates.cancelledAt = new Date().toISOString();
      updates.cancelledBy = callerIsStaff ? (req.user?.role || 'DOCTOR') : 'PATIENT';
    }

    if (canonicalStatus) {
      updates.status = canonicalStatus;
      updates.stage = statusToLegacyStage(canonicalStatus);
      const nowIso = new Date().toISOString();
      if (canonicalStatus === APPOINTMENT_STATUS.EN_ATTENTE && !apt?.checkedInAt) {
        updates.checkedInAt = nowIso;
      } else if (canonicalStatus === APPOINTMENT_STATUS.EN_BUREAU) {
        updates.calledAt = updates.calledAt || nowIso;
      } else if (canonicalStatus === APPOINTMENT_STATUS.TERMINE) {
        updates.completedAt = updates.completedAt || nowIso;
      }
    }

    if (apt) {
      db.update('appointments', a => a.id === apt.id, updates);
    }

    const io = req.app.get('io');
    if (io) {
      if (canonicalStatus === APPOINTMENT_STATUS.ANNULE && apt && apt.doctorId && apt.time) {
        emitSlotUpdate(io, {
          doctorId: apt.doctorId,
          dateIso: apt.dateIso || normalizeAppointmentDate(apt.date),
          time: apt.time,
          status: 'FREED'
        });
      }
      const targetDoc = apt?.doctorId || doctorId || null;
      if (targetDoc) {
        io.to(`doctor:${targetDoc}`).to(`cabinet:${targetDoc}`).to('admin').emit('appointment:updated', { id: targetId, updates });
      }
      const statusPid = apt?.patientId || apt?.bookerId;
      if (statusPid) {
        io.to(`patient:${statusPid}`).emit('appointment:updated', { id: targetId, updates });
      }
      io.emit('queue:updated', { doctorId: targetDoc, delayMinutes: db.get('delayMinutes') });
    }

    return res.json({
      success: true,
      message: 'Statut du rendez-vous mis à jour avec succès.',
      data: apt ? { ...apt, ...updates } : { id: targetId, status, ...updates }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

const CANCELLATION_MIN_HOURS = 4;

// Helper: Convert an appointment's date + time into a local Date instance
function getAppointmentDateTime(apt) {
  if (!apt) return null;
  const iso = apt.dateIso || normalizeAppointmentDate(apt.date, apt.createdAt);
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  let hours = 23;
  let minutes = 59;
  const timeStr = String(apt.time || '').trim();
  const match = timeStr.match(/(\d{1,2})[:hH](\d{2})?/);
  if (match) {
    hours = parseInt(match[1], 10);
    minutes = match[2] ? parseInt(match[2], 10) : 0;
  }
  return new Date(y, m - 1, d, hours, minutes, 0, 0);
}

// Helper: Check whether caller is medical/admin staff (exempt from patient 4-hour restriction)
function isStaffCaller(req) {
  const role = (req.user?.role || '').toUpperCase();
  return ['DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN', 'SECRETAIRE', 'SECRETARY'].includes(role);
}

// Helper: Resolve doctor email and notify them by email on patient cancellation
function notifyDoctorOfCancellation(apt, req) {
  try {
    if (!apt || apt.status === 'BLOCKED') return false;
    const doctorObj = db.findOne('doctors', d =>
      d.id === apt.doctorId || d.uuid === apt.doctorId || (apt.doctorName && d.name === apt.doctorName)
    );
    let doctorEmail = (doctorObj && doctorObj.email) || null;
    if (!doctorEmail && apt.doctorId) {
      const docUser = db.findOne('users', u =>
        u.uuid === apt.doctorId || u.doctorId === apt.doctorId || (doctorObj && u.uuid === doctorObj.userId)
      );
      if (docUser) doctorEmail = docUser.email;
    }
    if (!doctorEmail) return false;

    EmailService.sendDoctorAppointmentCancelledNotificationEmail({
      appointment: apt,
      doctorEmail,
      doctorName: apt.doctorName || doctorObj?.name || 'Docteur',
      hostUrl: req.headers.origin || process.env.CLIENT_URL || 'http://localhost:5173'
    }).then(resDoc => {
      console.log(`[Appointments] ✉️ Cancellation email dispatched to doctor ${doctorEmail} (Status: ${resDoc?.emailRecord?.status || 'OK'})`);
    }).catch(err => {
      console.error('[Appointments] ❌ Doctor cancellation email error:', err.message);
    });
    return true;
  } catch (err) {
    console.warn('[Appointments] ⚠️ Doctor cancellation email exception:', err.message);
    return false;
  }
}

// DELETE /api/appointments/:id - Cancel appointment (Requires authentication + ownership + 4h policy)
router.all(['/:id', '/:id/cancel'], verifyToken, (req, res, next) => {
  if (!['DELETE', 'PUT', 'POST'].includes(req.method)) return next();
  let apt = db.findOne('appointments', a => a.id === req.params.id);

  // Fallback lookup by date & time if ID doesn't directly match
  if (!apt && (req.query.time || req.query.date)) {
    const qTime = req.query.time ? req.query.time.replace('h', ':') : '';
    const qDate = req.query.date || '';
    apt = db.findOne('appointments', a => {
      const aTime = a.time ? a.time.replace('h', ':') : '';
      return (qTime && aTime === qTime) && (!qDate || a.date === qDate || a.dateIso === qDate);
    });
  }

  // If not in database
  if (!apt) {
    return res.status(404).json({
      success: false,
      message: 'Rendez-vous introuvable.'
    });
  }

  // Ownership check: non-staff patients can ONLY cancel their own appointment
  const callerIsStaff = isStaffCaller(req);
  if (!callerIsStaff) {
    const ownPhone = (req.user?.phone || '').replace(/[\s+]/g, '');
    const aptPhone = (apt.patientPhone || '').replace(/[\s+]/g, '');
    const ownsApt = (
      (apt.patientId && apt.patientId === req.user.uuid) ||
      (apt.bookerId && apt.bookerId === req.user.uuid) ||
      (ownPhone && aptPhone && aptPhone.includes(ownPhone))
    );
    if (!ownsApt) {
      return res.status(403).json({
        success: false,
        error: 'IDOR_ACCESS_DENIED',
        message: 'Accès non autorisé : vous ne pouvez annuler que vos propres rendez-vous.'
      });
    }
  }
  if (!callerIsStaff && apt.status !== 'BLOCKED') {
    const aptDt = getAppointmentDateTime(apt);
    if (aptDt) {
      const msRemaining = aptDt.getTime() - Date.now();
      const minMs = CANCELLATION_MIN_HOURS * 60 * 60 * 1000;
      if (msRemaining < minMs) {
        return res.status(400).json({
          success: false,
          code: 'CANCELLATION_TOO_LATE',
          minHours: CANCELLATION_MIN_HOURS,
          message: `Annulation impossible à moins de ${CANCELLATION_MIN_HOURS} heures du rendez-vous. Veuillez contacter directement le cabinet du médecin.`,
          messageAr: `لا يمكن إلغاء الموعد قبل أقل من ${CANCELLATION_MIN_HOURS} ساعات من توقيته. يرجى الاتصال مباشرة بعيادة الطبيب.`
        });
      }
    }
  }

  const wasAlreadyCancelled = normalizeAppointmentStatus(apt.status) === APPOINTMENT_STATUS.ANNULE;
  db.update('appointments', a => a.id === apt.id, {
    status: APPOINTMENT_STATUS.ANNULE,
    stage: 'ANNULE',
    cancelledAt: new Date().toISOString(),
    cancelledBy: callerIsStaff ? (req.user?.role || 'DOCTOR') : 'PATIENT'
  });

  // Notify doctor by email when a patient cancels their appointment
  let doctorNotifiedByEmail = false;
  if (!wasAlreadyCancelled && !callerIsStaff && apt.status !== 'BLOCKED') {
    doctorNotifiedByEmail = notifyDoctorOfCancellation(apt, req);
  }

  const io = req.app.get('io');
  if (io) {
    io.emit('queue:updated', { doctorId: apt.doctorId || 'doc-1', delayMinutes: db.get('delayMinutes') });
    io.emit('slot:unblocked', {
      id: req.params.id,
      doctorId: apt.doctorId || 'doc-1',
      date: apt.date,
      dateIso: apt.dateIso,
      time: apt.time
    });
    const cancelPayload = {
      id: req.params.id,
      doctorId: apt.doctorId || 'doc-1',
      doctorName: apt.doctorName,
      date: apt.date,
      dateIso: apt.dateIso,
      time: apt.time,
      patientName: apt.patientName
    };
    if (apt.doctorId) {
      emitSlotUpdate(io, {
        doctorId: apt.doctorId,
        dateIso: apt.dateIso || normalizeAppointmentDate(apt.date),
        time: apt.time,
        status: 'FREED'
      });
      io.to(`doctor:${apt.doctorId}`).to(`cabinet:${apt.doctorId}`).to('admin').emit('appointment:cancelled', cancelPayload);
      io.to(`doctor:${apt.doctorId}`).to(`cabinet:${apt.doctorId}`).to('admin').emit('appointment:updated', {
        id: req.params.id,
        doctorId: apt.doctorId,
        updates: { status: 'CANCELLED' }
      });
    }
    const cancelPid = apt.patientId || apt.bookerId;
    if (cancelPid) {
      io.to(`patient:${cancelPid}`).emit('appointment:cancelled', cancelPayload);
      io.to(`patient:${cancelPid}`).emit('appointment:updated', {
        id: req.params.id,
        doctorId: apt.doctorId,
        updates: { status: 'CANCELLED' }
      });
    }
  }

  // Specialized cancellation notification for Patient
  broadcastNotification(io, {
    space: 'patient',
    patientId: apt.patientId || apt.bookerId || null,
    patientName: apt.patientName,
    doctorId: apt.doctorId,
    doctorName: apt.doctorName,
    icon: '🚫',
    title: 'Rendez-vous Annulé',
    message: `Votre RDV chez ${apt.doctorName} (${apt.time}) a été annulé.`,
    category: 'rdv',
    actionUrl: '/patient/dashboard'
  });

  // Specialized cancellation notification for Doctor
  broadcastNotification(io, {
    space: 'doctor',
    doctorId: apt.doctorId,
    doctorName: apt.doctorName,
    patientId: apt.patientId,
    patientName: apt.patientName,
    icon: '🚫',
    title: 'RDV Annulé par Patient',
    message: `Le RDV de ${apt.patientName} (${apt.time}) a été annulé. Le créneau a été libéré.`,
    category: 'patient',
    actionUrl: '../Doctors_pages/doctor-dashboard.html'
  });

  res.json({
    success: true,
    message: 'Rendez-vous annulé avec succès. Le médecin a été notifié par email et le créneau a été libéré.',
    doctorNotifiedByEmail,
    data: { id: req.params.id, status: 'CANCELLED' }
  });
});

// =========================================================================
// PARTIAL PAYMENTS & INSTALLMENT SETTLEMENT (Acompte & Solde)
// =========================================================================

// GET /api/appointments/payments/ledger - Get all cash-in installments for a doctor's cabinet
router.get('/payments/ledger', verifyToken, (req, res) => {
  const callerRole = String(req.user?.role || '').toUpperCase();
  const isStaff = ['DOCTOR', 'PRATICIEN', 'SECRETARY', 'SECRETAIRE', 'ADMIN', 'SUPER_ADMIN'].includes(callerRole);
  if (!isStaff) {
    return res.status(403).json({ success: false, message: 'Accès réservé au cabinet.' });
  }
  const doctorId = req.query.doctorId || req.user?.doctorId || null;
  const allPayments = db.getCollection('appointmentPayments') || [];
  const filtered = doctorId
    ? allPayments.filter((p) => String(p.doctorId) === String(doctorId))
    : allPayments;
  filtered.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  res.json({ success: true, count: filtered.length, data: filtered });
});

// GET /api/appointments/:id/payments - Get installment history for a specific appointment
router.get('/:id/payments', verifyToken, (req, res) => {
  const callerRole = String(req.user?.role || '').toUpperCase();
  const isStaff = ['DOCTOR', 'PRATICIEN', 'SECRETARY', 'SECRETAIRE', 'ADMIN', 'SUPER_ADMIN'].includes(callerRole);
  if (!isStaff) {
    return res.status(403).json({ success: false, message: 'Accès réservé au cabinet.' });
  }
  const aptId = String(req.params.id);
  const allPayments = db.getCollection('appointmentPayments') || [];
  const list = allPayments
    .filter((p) => String(p.appointmentId) === aptId)
    .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  res.json({ success: true, count: list.length, data: list });
});

// POST /api/appointments/:id/payments - Record a new partial or final balance payment
router.post('/:id/payments', verifyToken, async (req, res) => {
  try {
    const callerRole = String(req.user?.role || '').toUpperCase();
    const isStaff = ['DOCTOR', 'PRATICIEN', 'SECRETARY', 'SECRETAIRE', 'ADMIN', 'SUPER_ADMIN'].includes(callerRole);
    if (!isStaff) {
      return res.status(403).json({ success: false, message: 'Accès réservé au cabinet.' });
    }

    const aptId = String(req.params.id);
    const mysqlDb = db.mysql;
    let apt = db.findOne('appointments', (a) => String(a.id) === aptId);
    let checkoutRow = null;

    if (!apt && mysqlDb && mysqlDb.isMysqlConnected()) {
      try {
        const chkRes = await mysqlDb.query(
          'SELECT * FROM checkout_handoffs WHERE id = ? OR appointment_id = ? LIMIT 1',
          [aptId, aptId]
        );
        if (chkRes.rows && chkRes.rows.length > 0) {
          checkoutRow = chkRes.rows[0];
          if (checkoutRow.appointment_id) {
            apt = db.findOne('appointments', (a) => String(a.id) === String(checkoutRow.appointment_id));
          }
        }
      } catch (e) {
        console.warn('[Payments] checkout_handoffs lookup note:', e.message);
      }
    }

    if (!apt && !checkoutRow) {
      return res.status(404).json({ success: false, message: 'Rendez-vous ou encaissement introuvable.' });
    }

    const targetDoctorId = apt?.doctorId || checkoutRow?.doctor_id || null;
    const isAdmin = callerRole === 'ADMIN' || callerRole === 'SUPER_ADMIN';
    if (!isAdmin && req.user?.doctorId && targetDoctorId && String(targetDoctorId) !== String(req.user.doctorId)) {
      return res.status(403).json({ success: false, message: 'Ce rendez-vous appartient à un autre cabinet.' });
    }

    const effectiveAptId = apt ? String(apt.id) : (checkoutRow?.appointment_id ? String(checkoutRow.appointment_id) : aptId);
    const total = apt
      ? (Number(apt.total ?? parseFloat(String(apt.fee || '0').replace(/[^0-9.]/g, ''))) || 0)
      : (Number(checkoutRow?.total) || 0);
    const prevPaid = apt
      ? (Number(apt.amountPaid ?? (apt.paymentStatus === 'PAID' ? total : 0)) || 0)
      : (Number(checkoutRow?.amount_paid) || 0);
    const prevRemaining = Math.max(0, Math.round((total - prevPaid) * 100) / 100);

    const rawAmount = Number(req.body?.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Le montant encaissé doit être supérieur à 0 TND.' });
    }
    const cleanAmount = prevRemaining > 0
      ? Math.min(prevRemaining, Math.round(rawAmount * 100) / 100)
      : Math.round(rawAmount * 100) / 100;

    const paymentMode = String(req.body?.paymentMode || req.body?.mode || 'Espèces').trim();
    const note = String(req.body?.note || '').trim();
    const nextDueDate = req.body?.paymentDueDate || req.body?.dueDate || apt?.paymentDueDate || checkoutRow?.payment_due_date || null;

    const dbUser = req.user?.uuid ? db.findOne('users', (u) => u.uuid === req.user.uuid) : null;
    const receivedByName = String(dbUser?.name || req.user?.name || 'Secrétariat').trim();
    const nowIso = new Date().toISOString();

    const newPaid = Math.round((prevPaid + cleanAmount) * 100) / 100;
    const newRemaining = Math.max(0, Math.round((total - newPaid) * 100) / 100);
    const newStatus = newRemaining <= 0 ? 'PAID' : 'PARTIAL';

    const installment = {
      id: `pay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      appointmentId: effectiveAptId,
      doctorId: targetDoctorId,
      patientId: apt?.patientId || null,
      patientName: apt?.patientName || checkoutRow?.patient_name || 'Patient',
      amount: cleanAmount,
      paymentMode,
      receivedById: req.user?.uuid || null,
      receivedByName,
      receivedByRole: callerRole,
      note: note || (newRemaining <= 0 ? 'Solde final réglé' : `Versement partiel (${newPaid}/${total} TND)`),
      createdAt: nowIso
    };

    db.insert('appointmentPayments', installment);

    const existingAllPayments = (db.getCollection('appointmentPayments') || [])
      .filter((p) => String(p.appointmentId) === effectiveAptId || String(p.appointmentId) === aptId)
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    const prevHistory = Array.isArray(apt?.paymentHistory) ? apt.paymentHistory : [];
    const nextHistory = existingAllPayments.length > 0 ? existingAllPayments : [...prevHistory, installment];

    const nextStatut = newStatus === 'PAID'
      ? 'Terminée & Réglée'
      : `Paiement Partiel (${newPaid}/${total} TND)`;

    let updatedApt = null;
    if (apt) {
      updatedApt = db.update('appointments', (a) => String(a.id) === String(apt.id), {
        paid: newStatus === 'PAID',
        paymentStatus: newStatus,
        amountPaid: newPaid,
        remainingAmount: newRemaining,
        paymentDueDate: newRemaining > 0 ? nextDueDate : null,
        paymentHistory: nextHistory,
        mode: paymentMode,
        statut: nextStatut,
        collectedBy: receivedByName,
        validatedBy: receivedByName,
        collectedAt: nowIso,
        billingDetails: {
          ...(apt.billingDetails && typeof apt.billingDetails === 'object' ? apt.billingDetails : {}),
          total,
          mode: paymentMode,
          paymentStatus: newStatus,
          amountPaid: newPaid,
          remainingAmount: newRemaining,
          paymentDueDate: newRemaining > 0 ? nextDueDate : null,
          paymentHistory: nextHistory,
          paid: newStatus === 'PAID',
          statut: nextStatut,
          collectedBy: receivedByName,
          validatedBy: receivedByName
        }
      });
    }

    // Keep checkout_handoffs in sync so Caisse refresh always reflects the updated paid/remaining totals
    if (mysqlDb && mysqlDb.isMysqlConnected()) {
      try {
        await mysqlDb.query(
          `UPDATE checkout_handoffs
              SET amount_paid = ?, remaining_amount = ?, payment_due_date = ?,
                  payment_mode = ?, collected_by = ?, collected_at = ?
            WHERE appointment_id = ? OR id = ?`,
          [
            newPaid,
            newRemaining,
            newRemaining > 0 && nextDueDate ? String(nextDueDate).slice(0, 10) : null,
            paymentMode,
            receivedByName,
            mysqlDb.toMySqlDate(nowIso),
            effectiveAptId,
            aptId
          ]
        );
      } catch (e) {
        console.warn('[Payments] checkout_handoffs sync note:', e.message);
      }
    }

    const responseApt = updatedApt || {
      id: effectiveAptId,
      doctorId: targetDoctorId,
      total,
      amountPaid: newPaid,
      remainingAmount: newRemaining,
      paymentStatus: newStatus,
      paymentDueDate: newRemaining > 0 ? nextDueDate : null,
      paymentHistory: nextHistory,
      mode: paymentMode,
      statut: nextStatut,
      collectedBy: receivedByName
    };

    const io = req.app.get('io');
    if (io && targetDoctorId) {
      io.to(`doctor:${targetDoctorId}`).emit('appointment:updated', {
        id: effectiveAptId,
        updates: {
          paymentStatus: newStatus,
          amountPaid: newPaid,
          remainingAmount: newRemaining,
          paymentHistory: nextHistory
        }
      });
    }

    res.status(201).json({
      success: true,
      message: newStatus === 'PAID'
        ? `Solde réglé (${cleanAmount} TND • ${paymentMode}). Dossier soldé !`
        : `Versement enregistré (${cleanAmount} TND • Reste ${newRemaining} TND).`,
      data: {
        installment,
        appointment: responseApt
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur enregistrement versement: ' + err.message });
  }
});

module.exports = router;

