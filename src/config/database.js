const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const mysqlDb = require('./mysql');
const { toMySqlDate, parseJsonSafe } = mysqlDb;
const { normalizeAppointmentStatus, statusToLegacyStage } = require('../utils/appointmentStatus');
const { encryptMedicalField, decryptMedicalField } = require('../utils/crypto.security');

// AES-256-GCM helpers for MySQL JSON & LONGTEXT clinical columns (INPDP Law 2004-63)
function encryptJsonEnvelope(obj) {
  if (obj === null || obj === undefined) return null;
  try {
    return JSON.stringify({ _enc: encryptMedicalField(obj) });
  } catch (err) {
    console.warn('[DB Crypto] Falling back to JSON serialization:', err.message);
    return JSON.stringify(obj);
  }
}

function decryptJsonEnvelope(raw, fallback = {}) {
  const parsed = parseJsonSafe(raw, fallback);
  if (parsed && typeof parsed === 'object' && typeof parsed._enc === 'string') {
    try {
      const dec = decryptMedicalField(parsed._enc);
      return (dec && typeof dec === 'object') ? dec : fallback;
    } catch (err) {
      console.warn('[DB Crypto] Failed to decrypt JSON envelope:', err.message);
      return fallback;
    }
  }
  return parsed ?? fallback;
}

function encryptTextField(val) {
  if (val === null || val === undefined || val === '') return '';
  try {
    return encryptMedicalField(val);
  } catch {
    return typeof val === 'string' ? val : JSON.stringify(val);
  }
}

function decryptTextField(raw, fallback = '') {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'string' && raw.startsWith('$AES256GCM$')) {
    try {
      return decryptMedicalField(raw);
    } catch (err) {
      console.warn('[DB Crypto] Failed to decrypt text field:', err.message);
      return fallback;
    }
  }
  return parseJsonSafe(raw, raw);
}

const DB_FILE = fs.existsSync(path.join(__dirname, '..', '..', '..', 'data', 'database.json')) ? path.join(__dirname, '..', '..', '..', 'data', 'database.json') : path.join(__dirname, '..', '..', 'data', 'database.json');

// Helper to safely load JSON
function loadJson(filePath, fallback = null) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.error(`[DB] Error loading ${filePath}:`, err.message);
  }
  return fallback;
}

// Default doctor schedule template
function getDefaultDoctorSchedule(doctorId = 'doc-1') {
  return {
    doctorId,
    slotDuration: 20,
    bufferTime: 0,
    maxDailyPatients: 25,
    emergencySlots: '2',
    modes: { cabinet: true, teleconsult: true, domicile: false },
    leave: { start: '', end: '', reason: '' },
    leaves: [],
    days: {
      lundi: { isOpen: true, matinStart: '08:30', matinEnd: '13:00', pauseStart: '13:00', pauseEnd: '14:00', apremStart: '14:00', apremEnd: '18:30', walkin: true },
      mardi: { isOpen: true, matinStart: '08:30', matinEnd: '13:00', pauseStart: '13:00', pauseEnd: '14:00', apremStart: '14:00', apremEnd: '18:30', walkin: true },
      mercredi: { isOpen: true, matinStart: '08:30', matinEnd: '13:00', pauseStart: '13:00', pauseEnd: '14:00', apremStart: '14:00', apremEnd: '18:30', walkin: true },
      jeudi: { isOpen: true, matinStart: '08:30', matinEnd: '13:00', pauseStart: '13:00', pauseEnd: '14:00', apremStart: '14:00', apremEnd: '18:30', walkin: true },
      vendredi: { isOpen: true, matinStart: '08:30', matinEnd: '13:00', pauseStart: '13:00', pauseEnd: '14:00', apremStart: '14:00', apremEnd: '18:30', walkin: true },
      samedi: { isOpen: true, matinStart: '08:30', matinEnd: '13:30', pauseStart: '', pauseEnd: '', apremStart: '', apremEnd: '', walkin: true },
      dimanche: { isOpen: false, matinStart: '09:00', matinEnd: '13:00', pauseStart: '', pauseEnd: '', apremStart: '', apremEnd: '', walkin: false }
    },
    updatedAt: new Date().toISOString()
  };
}

// Initial Seeding Logic
function getSeedData() {
  const doctorsData = loadJson(path.join(__dirname, '..', '..', 'pages', 'Doctors_pages', 'doctors.json'), []);
  const adminData = loadJson(path.join(__dirname, '..', '..', 'pages', 'Admin_pages', 'admin-db.json'), {});
  const patientsData = loadJson(path.join(__dirname, '..', '..', 'pages', 'Patients_pages', 'patients-queue.json'), {});

  // Default hashed password for demo accounts: "Saha2026!"
  const salt = bcrypt.genSaltSync(10);
  const defaultHash = bcrypt.hashSync('Saha2026!', salt);

  const initialUsers = [
    {
      uuid: 'usr-admin',
      email: 'admin@sahatn.tn',
      passwordHash: defaultHash,
      name: 'Super Administrateur',
      role: 'SUPER_ADMIN',
      createdAt: new Date().toISOString()
    },
    {
      uuid: 'usr-8812',
      email: 'dr.selim@sahatn.tn',
      passwordHash: defaultHash,
      name: 'Dr. Selim Ben Ali',
      role: 'DOCTOR',
      doctorId: 'doc-1',
      createdAt: new Date().toISOString()
    }
  ];

  return {
    users: initialUsers,
    doctors: [],
    appointments: [],
    delayMinutes: 0,
    patientHealthRecords: [],
    medicalDocuments: [],
    dependents: [],
    prescriptions: [],
    reviews: [],
    praticienRequests: [],
    auditLogs: [],
    notifications: [],
    appointmentPayments: []
  };
}

class Database {
  constructor() {
    this.data = null;
    this.mysql = mysqlDb;
    this.postgres = mysqlDb; // Legacy compatibility alias
    this.init();
    this.initMysql();
  }

  async initMysql() {
    try {
      const conn = await mysqlDb.testConnection();
      if (conn.ok) {
        console.log(`🐬 [MySQL] Connected to "${conn.database}" (${conn.version}) at ${conn.timestamp}`);
        try {
          await mysqlDb.initSchema();
          await this.loadFromMysql();
          const { migrateDatabaseImagesToAvif } = require('../utils/avifMigration');
          await migrateDatabaseImagesToAvif(this, mysqlDb);
        } catch (e) {
          console.warn('[MySQL] Schema/hydration note:', e.message);
        }
      } else {
        if (process.env.NODE_ENV === 'production' && (process.env.USE_MYSQL === 'true' || process.env.USE_POSTGRES === 'true')) {
          console.error(`🚨 [CRITICAL DB] MySQL connection failed in PRODUCTION (${conn.error}). Running on local JSON fallback is unsafe for multi-instance production deployments!`);
        } else {
          console.log(`ℹ️  [DB] MySQL not connected (${conn.error}). Using relational JSON persistence (data/database.json).`);
        }
      }
    } catch (e) {
      console.log(`ℹ️  [DB] MySQL connection check: ${e.message}`);
    }
  }

  async loadFromMysql() {
    if (!mysqlDb.isMysqlConnected()) return false;
    const toIso = (val) => (val instanceof Date ? val.toISOString() : val || null);
    try {
      const dRes = await mysqlDb.query('SELECT * FROM doctors;');
      if (dRes.rows && dRes.rows.length) {
        this.data.doctors = dRes.rows.map(d => ({
          ...d,
          cnam: Boolean(d.cnam),
          telehealth: Boolean(d.telehealth),
          rating: d.rating !== null && d.rating !== undefined ? Number(d.rating) : 5.0,
          cvFileName: d.cv_file_name || d.cvFileName || null,
          cvFileData: d.cv_file_data || d.cvFileData || null,
          signature: d.signature || d.signature_data || d.signatureData || null,
          signatureData: d.signature_data || d.signature || d.signatureData || null,
          stamp: d.stamp || d.stamp_data || d.stampData || null,
          stampData: d.stamp_data || d.stamp || d.stampData || null,
          specialtyFr: d.specialty_fr || d.specialty,
          specialtyAr: d.specialty_ar,
          specialtyId: d.specialty_id,
          reviewsCount: Number(d.reviews_count) || 0,
          reviewCount: Number(d.review_count) || 0,
          cnamReimbursement: d.cnam_reimbursement,
          cnamType: d.cnam_type,
          cnamCode: d.cnam_code,
          insuranceAccepted: d.insurance_accepted !== 0 && d.insurance_accepted !== false,
          active: d.active !== 0 && d.active !== false && d.account_finalized !== 0 && d.account_finalized !== false,
          accountFinalized: Boolean(d.account_finalized === 1 || d.account_finalized === true || d.accountFinalized === true),
          createdAt: toIso(d.created_at)
        }));
      }

      const uRes = await mysqlDb.query('SELECT * FROM users;');
      if (uRes.rows && uRes.rows.length) {
        this.data.users = uRes.rows.map(u => ({
          ...u,
          avatar: u.avatar || null,
          passwordHash: u.password_hash,
          doctorId: u.doctor_id,
          accountStatus: u.account_status || 'ACTIVE',
          secretaryPermissions: parseJsonSafe(u.secretary_permissions, null),
          createdAt: toIso(u.created_at)
        }));
      }

      let paymentsByApt = {};
      try {
        const payRes = await mysqlDb.query('SELECT * FROM appointment_payments ORDER BY created_at ASC;');
        if (payRes.rows) {
          this.data.appointmentPayments = payRes.rows.map(p => ({
            id: p.id,
            appointmentId: p.appointment_id,
            doctorId: p.doctor_id,
            patientId: p.patient_id,
            patientName: p.patient_name,
            amount: Number(p.amount) || 0,
            paymentMode: p.payment_mode || 'Espèces',
            receivedById: p.received_by_id,
            receivedByName: p.received_by_name || 'Secrétariat',
            receivedByRole: p.received_by_role || 'SECRETARY',
            note: p.note || '',
            createdAt: toIso(p.created_at)
          }));
          this.data.appointmentPayments.forEach(p => {
            const key = String(p.appointmentId);
            if (!paymentsByApt[key]) paymentsByApt[key] = [];
            paymentsByApt[key].push(p);
          });
        }
      } catch (e) { /* table may not exist yet */ }

      const aRes = await mysqlDb.query('SELECT * FROM appointments;');
      if (aRes.rows && aRes.rows.length) {
        this.data.appointments = aRes.rows.map(a => {
          const billing = parseJsonSafe(a.billing_details || a.billingDetails, null);
          const canonicalStatus = normalizeAppointmentStatus(a.status);
          const aptPayments = paymentsByApt[String(a.id)] || (Array.isArray(billing?.paymentHistory) ? billing.paymentHistory : []);
          const resolvedTotal = billing?.total !== undefined ? Number(billing.total) : (parseFloat(String(a.fee || '0').replace(/[^0-9.]/g, '')) || 0);
          const colPaid = a.amount_paid !== undefined && a.amount_paid !== null ? Number(a.amount_paid) : null;
          const colRem = a.remaining_amount !== undefined && a.remaining_amount !== null ? Number(a.remaining_amount) : null;
          const resolvedStatus = a.payment_status || billing?.paymentStatus || null;
          const resolvedPaid = colPaid !== null && (colPaid > 0 || resolvedStatus === 'PARTIAL' || resolvedStatus === 'UNPAID')
            ? colPaid
            : (billing?.amountPaid !== undefined ? Number(billing.amountPaid) : (resolvedStatus === 'PAID' ? resolvedTotal : 0));
          const resolvedRem = colRem !== null && (colRem > 0 || resolvedStatus === 'PARTIAL' || resolvedStatus === 'PAID')
            ? colRem
            : (billing?.remainingAmount !== undefined ? Number(billing.remainingAmount) : Math.max(0, Math.round((resolvedTotal - resolvedPaid) * 100) / 100));
          return {
            ...a,
            ...(billing && typeof billing === 'object' ? {
              baseFee: billing.baseFee,
              total: billing.total,
              partPatient: billing.partPatient,
              partCnam: billing.partCnam,
              mode: billing.mode,
              cnam: billing.cnam,
              acte: billing.acte,
              extraActs: billing.extraActs,
              isFreeControl: billing.isFreeControl,
              paymentStatus: billing.paymentStatus,
              statut: billing.statut,
              paid: billing.paid,
              validatedBy: billing.validatedBy,
              validatedRole: billing.validatedRole,
              collectedBy: billing.collectedBy || billing.validatedBy,
              completedAt: billing.completedAt,
              notes: billing.notes || a.notes
            } : {}),
            ...(resolvedStatus ? { paymentStatus: resolvedStatus } : {}),
            amountPaid: resolvedPaid,
            remainingAmount: resolvedRem,
            paymentDueDate: a.payment_due_date ? (a.payment_due_date instanceof Date ? a.payment_due_date.toISOString().split('T')[0] : String(a.payment_due_date).slice(0, 10)) : (billing?.paymentDueDate || null),
            paymentHistory: aptPayments,
            billingDetails: billing,
            patientId: a.patient_id,
            patientName: a.patient_name,
            patientPhone: a.patient_phone,
            doctorId: a.doctor_id,
            doctorName: a.doctor_name,
            ticketNumber: a.ticket_number,
            queuePosition: a.queue_position ?? null,
            checkedInAt: toIso(a.checked_in_at),
            calledAt: toIso(a.called_at),
            completedAt: toIso(a.completed_at) || billing?.completedAt || null,
            status: canonicalStatus,
            stage: statusToLegacyStage(canonicalStatus),
            createdAt: toIso(a.created_at),
            dateIso: a.date_iso || a.dateIso || null
          };
        });
      }

      const pRes = await mysqlDb.query('SELECT * FROM praticien_requests;');
      if (pRes.rows && pRes.rows.length) {
        this.data.praticienRequests = pRes.rows.map(p => ({
          ...p,
          cnam: Boolean(p.cnam),
          specialtyId: p.specialty_id,
          cvFileName: p.cv_file_name,
          cvFileData: p.cv_file_data || null,
          signature: p.signature || p.signature_data || p.signatureData || null,
          signatureData: p.signature_data || p.signature || p.signatureData || null,
          stamp: p.stamp || p.stamp_data || p.stampData || null,
          stampData: p.stamp_data || p.stamp || p.stampData || null,
          avatar: p.avatar || null,
          doctorId: p.doctor_id || null,
          accountFinalized: Boolean(p.account_finalized || p.accountFinalized),
          createdAt: toIso(p.created_at)
        }));
      }

      try {
        const subRes = await mysqlDb.query('SELECT * FROM doctor_subscriptions;');
        if (subRes.rows && subRes.rows.length) {
          this.data.doctorSubscriptions = subRes.rows.map(s => ({
            id: s.id,
            doctorId: s.doctor_id,
            planId: s.plan_id,
            planName: s.plan_name,
            billingCycle: s.billing_cycle,
            status: s.status,
            startsAt: toIso(s.starts_at),
            expiresAt: toIso(s.expires_at),
            lastPaymentId: s.last_payment_id,
            updatedAt: toIso(s.updated_at)
          }));
        }
      } catch (e) { /* table may not exist yet */ }

      try {
        const payRes = await mysqlDb.query('SELECT * FROM offline_payments ORDER BY created_at DESC;');
        if (payRes.rows && payRes.rows.length) {
          this.data.offlinePayments = payRes.rows.map(p => ({
            id: p.id,
            referenceCode: p.reference_code,
            doctorId: p.doctor_id,
            doctorName: p.doctor_name,
            doctorEmail: p.doctor_email,
            planId: p.plan_id,
            planName: p.plan_name,
            billingCycle: p.billing_cycle,
            amountTnd: Number(p.amount_tnd),
            method: p.method,
            transactionRef: p.transaction_ref,
            receiptUrl: p.receipt_url,
            notes: p.notes,
            status: p.status,
            reviewedBy: p.reviewed_by,
            reviewedAt: toIso(p.reviewed_at),
            rejectionReason: p.rejection_reason,
            createdAt: toIso(p.created_at)
          }));
        }
      } catch (e) { /* table may not exist yet */ }

      const loadJsonBacked = async (sql, targetKey, mapper) => {
        try {
          const r = await mysqlDb.query(sql);
          if (r.rows && r.rows.length) {
            this.data[targetKey] = r.rows.map(row => {
              const payload = parseJsonSafe(row.payload, {});
              return mapper(row, payload);
            });
          }
        } catch (e) { /* ignore if table not ready */ }
      };

      await loadJsonBacked('SELECT * FROM reviews ORDER BY created_at DESC;', 'reviews', (r, payload) => ({
        ...payload,
        id: r.id,
        doctorId: r.doctor_id,
        patientId: r.patient_id,
        patientName: r.patient_name,
        rating: Number(r.rating) || 5.0,
        comment: r.comment || '',
        status: r.status || 'PUBLIÉ',
        createdAt: toIso(r.created_at)
      }));

      await loadJsonBacked('SELECT * FROM prescriptions ORDER BY created_at DESC;', 'prescriptions', (r, payload) => ({
        ...payload,
        id: r.id,
        appointmentId: r.appointment_id,
        patientId: r.patient_id,
        doctorId: r.doctor_id,
        medications: parseJsonSafe(r.medications, payload?.medications || []),
        notes: r.notes || payload?.notes || '',
        createdAt: toIso(r.created_at)
      }));

      await loadJsonBacked('SELECT * FROM patient_health_records;', 'patientHealthRecords', (r, rawPayload) => {
        const payload = decryptJsonEnvelope(rawPayload, {});
        const decAllergies = decryptTextField(r.allergies, payload?.allergies || '');
        const decChronic = decryptTextField(r.chronic_conditions, payload?.chronicConditions || '');
        const decEmergency = decryptJsonEnvelope(r.emergency_contact, payload?.emergencyContact || null);
        return {
          ...payload,
          id: r.id,
          patientId: r.patient_id,
          bloodType: payload?.bloodType || r.blood_type || null,
          allergies: decAllergies,
          chronicConditions: decChronic,
          emergencyContact: decEmergency,
          createdAt: toIso(r.created_at)
        };
      });

      await loadJsonBacked('SELECT * FROM medical_documents ORDER BY created_at DESC;', 'medicalDocuments', (r, rawPayload) => {
        const payload = decryptJsonEnvelope(rawPayload, {});
        return {
          ...payload,
          id: r.id,
          patientId: r.patient_id,
          doctorId: r.doctor_id,
          title: payload?.title || r.title,
          documentType: payload?.documentType || r.document_type,
          fileUrl: payload?.fileUrl || r.file_url,
          fileName: payload?.fileName || r.file_name,
          createdAt: toIso(r.created_at)
        };
      });

      await loadJsonBacked('SELECT * FROM dependents ORDER BY created_at DESC;', 'dependents', (r, payload) => ({
        ...payload,
        id: r.id,
        userId: r.user_id,
        name: r.name,
        relationship: r.relationship,
        dateOfBirth: r.date_of_birth,
        createdAt: toIso(r.created_at)
      }));

      await loadJsonBacked('SELECT * FROM claims ORDER BY created_at DESC;', 'claims', (r, payload) => ({
        ...payload,
        id: r.id,
        patientId: r.patient_id,
        doctorId: r.doctor_id,
        appointmentId: r.appointment_id,
        amount: r.amount,
        cnamCode: r.cnam_code,
        status: r.status,
        createdAt: toIso(r.created_at)
      }));

      await loadJsonBacked('SELECT * FROM revoked_tokens;', 'revokedTokens', (r) => ({
        id: r.id,
        token: r.token,
        expiresAt: toIso(r.expires_at),
        revokedAt: toIso(r.revoked_at)
      }));

      await loadJsonBacked('SELECT * FROM notifications ORDER BY created_at DESC;', 'notifications', (r, payload) => ({
        ...payload,
        id: r.id,
        space: r.space || payload?.space || 'admin',
        category: r.category || payload?.category || 'system',
        title: r.title,
        message: r.message,
        read: Boolean(r.read),
        createdAt: toIso(r.created_at)
      }));

      await loadJsonBacked('SELECT * FROM referral_letters;', 'referralLetters', (r, payload) => ({
        ...payload,
        id: r.id,
        fromDoctorId: r.from_doctor_id,
        toDoctorId: r.to_doctor_id,
        patientId: r.patient_id,
        patientName: r.patient_name,
        status: r.status,
        createdAt: toIso(r.created_at)
      }));
      if (Array.isArray(this.data.referralLetters)) {
        this.data.referralLetters.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      }

      try {
        const auditRes = await mysqlDb.query('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT 5000;');
        if (auditRes.rows && auditRes.rows.length) {
          this.data.auditLogs = auditRes.rows.map(a => ({
            id: a.id,
            timestamp: toIso(a.timestamp),
            tunisTime: a.tunis_time,
            prevHash: a.prev_hash,
            hash: a.hash,
            action: a.action,
            actor: parseJsonSafe(a.actor, {}),
            resource: a.resource,
            clientIp: a.client_ip,
            status: a.status,
            details: a.details,
            compliance: a.compliance
          }));
        }
      } catch (e) { /* ignore */ }

      try {
        const schedRes = await mysqlDb.query('SELECT * FROM doctor_schedules;');
        if (schedRes.rows && schedRes.rows.length) {
          const map = { ...(this.data.doctorSchedules || {}) };
          for (const row of schedRes.rows) {
            const parsed = parseJsonSafe(row.schedule, null);
            if (row.doctor_id && parsed) map[row.doctor_id] = parsed;
          }
          this.data.doctorSchedules = map;
        }
      } catch (e) { /* ignore */ }

      this.save();
      console.log(`✅ [DB] Hydrated ${this.data.doctors.length} doctors and ${this.data.users.length} users directly from MySQL.`);
      return true;
    } catch (e) {
      console.warn('[DB] loadFromMysql note:', e.message);
      return false;
    }
  }

  async loadFromPostgres() {
    return this.loadFromMysql();
  }

  isMysqlConnected() {
    return mysqlDb.isMysqlConnected();
  }

  isPostgresConnected() {
    return mysqlDb.isMysqlConnected();
  }

  async mysqlQuery(text, params) {
    return mysqlDb.query(text, params);
  }

  async pgQuery(text, params) {
    return mysqlDb.query(text, params);
  }

  async query(text, params) {
    return mysqlDb.query(text, params);
  }

  async syncToPostgres(collection, action, item) {
    return this.syncToMysql(collection, action, item);
  }

  getMysqlStatus() {
    return {
      connected: mysqlDb.isMysqlConnected(),
      lastError: mysqlDb.getLastError(),
      config: mysqlDb.getConfigSummary()
    };
  }

  getPostgresStatus() {
    return this.getMysqlStatus();
  }

  async syncToMysql(collection, action, item) {
    if (!mysqlDb.isMysqlConnected()) return;
    try {
      if (collection === 'users') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO users (uuid, email, password_hash, name, role, doctor_id, phone, avatar, secretary_permissions, account_status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               password_hash = VALUES(password_hash),
               name = VALUES(name),
               role = VALUES(role),
               doctor_id = VALUES(doctor_id),
               phone = VALUES(phone),
               avatar = VALUES(avatar),
               secretary_permissions = VALUES(secretary_permissions),
               account_status = VALUES(account_status);`,
            [
              item.uuid,
              item.email,
              item.passwordHash || item.password_hash,
              item.name,
              item.role || 'PATIENT',
              item.doctorId || item.doctor_id || null,
              item.phone || null,
              item.avatar || null,
              item.secretaryPermissions ? JSON.stringify(item.secretaryPermissions) : (item.secretary_permissions || null),
              item.accountStatus || item.account_status || 'ACTIVE',
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM users WHERE uuid = ?;`, [item.uuid]);
        }
      } else if (collection === 'doctors') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO doctors (id, uuid, name, title, specialty, city, delegation, address, phone, email, fee, cnam, cnam_code, telehealth, rating, reviews_count, avatar, cv_file_name, cv_file_data, signature, signature_data, stamp, stamp_data, active, account_finalized, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               name = VALUES(name),
               specialty = VALUES(specialty),
               city = VALUES(city),
               fee = VALUES(fee),
               cnam = VALUES(cnam),
               cnam_code = VALUES(cnam_code),
               avatar = VALUES(avatar),
               cv_file_name = VALUES(cv_file_name),
               cv_file_data = VALUES(cv_file_data),
               signature = VALUES(signature),
               signature_data = VALUES(signature_data),
               stamp = VALUES(stamp),
               stamp_data = VALUES(stamp_data),
               rating = VALUES(rating),
               reviews_count = VALUES(reviews_count),
               active = VALUES(active),
               account_finalized = VALUES(account_finalized);`,
            [
              item.id,
              item.uuid || item.id,
              item.name,
              item.title || 'Dr.',
              item.specialty || item.spec,
              item.city,
              item.delegation,
              item.address,
              item.phone,
              item.email,
              item.fee || '70 TND',
              item.cnam !== false ? 1 : 0,
              item.cnamCode || item.cnam_code || null,
              item.telehealth === true ? 1 : 0,
              Number(item.rating) || 5.0,
              Number(item.reviewsCount) || 0,
              item.avatar || null,
              item.cvFileName || item.cv_file_name || null,
              item.cvFileData || item.cv_file_data || null,
              item.signature || item.signatureData || null,
              item.signatureData || item.signature || null,
              item.stamp || item.stampData || null,
              item.stampData || item.stamp || null,
              (item.active !== false && item.accountFinalized !== false) ? 1 : 0,
              item.accountFinalized === true ? 1 : 0,
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM doctors WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'reviews') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO reviews (id, doctor_id, patient_id, patient_name, rating, comment, status, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               rating = VALUES(rating),
               comment = VALUES(comment),
               status = VALUES(status),
               payload = VALUES(payload);`,
            [
              item.id,
              item.doctorId,
              item.patientId || null,
              item.patientName || item.patient,
              parseFloat(item.rating) || 5.0,
              item.comment || '',
              (item.status || 'PUBLIÉ').toUpperCase(),
              JSON.stringify(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM reviews WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'appointments') {
        if (action === 'insert' || action === 'update') {
          const canonicalStatus = normalizeAppointmentStatus(item.status || item.stage);
          const billingPayload = item.billingDetails && typeof item.billingDetails === 'object'
            ? item.billingDetails
            : {
                baseFee: item.baseFee,
                total: item.total,
                partPatient: item.partPatient,
                partCnam: item.partCnam,
                mode: item.mode,
                cnam: item.cnam,
                acte: item.acte,
                extraActs: item.extraActs,
                isFreeControl: item.isFreeControl,
                paymentStatus: item.paymentStatus,
                amountPaid: item.amountPaid,
                remainingAmount: item.remainingAmount,
                paymentDueDate: item.paymentDueDate,
                paymentHistory: item.paymentHistory,
                statut: item.statut,
                paid: item.paid,
                collectedBy: item.collectedBy,
                validatedBy: item.validatedBy,
                completedAt: item.completedAt,
                notes: item.notes
              };
          await mysqlDb.query(
            `INSERT INTO appointments (id, patient_id, patient_name, patient_phone, doctor_id, doctor_name, specialty, date, date_iso, time, type, fee, ticket_number, queue_position, checked_in_at, called_at, completed_at, status, payment_status, amount_paid, remaining_amount, payment_due_date, billing_details, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               status = VALUES(status),
               time = VALUES(time),
               date = VALUES(date),
               date_iso = VALUES(date_iso),
               fee = COALESCE(VALUES(fee), fee),
               ticket_number = COALESCE(VALUES(ticket_number), ticket_number),
               queue_position = COALESCE(VALUES(queue_position), queue_position),
               checked_in_at = COALESCE(VALUES(checked_in_at), checked_in_at),
               called_at = COALESCE(VALUES(called_at), called_at),
               completed_at = COALESCE(VALUES(completed_at), completed_at),
               payment_status = COALESCE(VALUES(payment_status), payment_status),
               amount_paid = VALUES(amount_paid),
               remaining_amount = VALUES(remaining_amount),
               payment_due_date = VALUES(payment_due_date),
               billing_details = COALESCE(VALUES(billing_details), billing_details);`,
            [
              item.id,
              item.patientId || null,
              item.patientName || 'Patient',
              item.patientPhone || null,
              item.doctorId,
              item.doctorName || null,
              item.specialty || null,
              item.date || null,
              item.dateIso || item.date_iso || null,
              item.time || null,
              item.type || 'PRESENTIEL',
              item.fee || '70 TND',
              item.ticketNumber || item.ticket || null,
              item.queuePosition !== undefined && item.queuePosition !== null ? Number(item.queuePosition) : null,
              toMySqlDate(item.checkedInAt || item.checked_in_at) || null,
              toMySqlDate(item.calledAt || item.called_at) || null,
              toMySqlDate(item.completedAt || item.completed_at) || null,
              canonicalStatus,
              item.paymentStatus || null,
              Number(item.amountPaid) || 0,
              Number(item.remainingAmount) || 0,
              item.paymentDueDate || null,
              JSON.stringify(billingPayload),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM appointments WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'appointmentPayments') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO appointment_payments (id, appointment_id, doctor_id, patient_id, patient_name, amount, payment_mode, received_by_id, received_by_name, received_by_role, note, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               amount = VALUES(amount),
               payment_mode = VALUES(payment_mode),
               note = VALUES(note);`,
            [
              item.id,
              item.appointmentId,
              item.doctorId,
              item.patientId || null,
              item.patientName || null,
              Number(item.amount) || 0,
              item.paymentMode || 'Espèces',
              item.receivedById || null,
              item.receivedByName || 'Secrétariat',
              item.receivedByRole || 'SECRETARY',
              item.note || null,
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM appointment_payments WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'praticienRequests') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO praticien_requests (id, uuid, name, firstname, lastname, email, phone, postal, objet, spec, specialty_id, city, delegation, address, ordre, cnam, cv_file_name, cv_file_data, signature, signature_data, stamp, stamp_data, avatar, fee, date, status, doctor_id, account_finalized, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               status = VALUES(status),
               cv_file_name = VALUES(cv_file_name),
               cv_file_data = VALUES(cv_file_data),
               signature = VALUES(signature),
               signature_data = VALUES(signature_data),
               stamp = VALUES(stamp),
               stamp_data = VALUES(stamp_data),
               avatar = VALUES(avatar),
               doctor_id = VALUES(doctor_id),
               account_finalized = VALUES(account_finalized);`,
            [
              item.id,
              item.uuid || item.id,
              item.name,
              item.firstname || null,
              item.lastname || null,
              item.email,
              item.phone || null,
              item.postal || null,
              item.objet || null,
              item.spec || null,
              item.specialtyId || null,
              item.city || null,
              item.delegation || null,
              item.address || null,
              item.ordre || null,
              item.cnam === true ? 1 : 0,
              item.cvFileName || item.cv_file_name || null,
              item.cvFileData || item.cv_file_data || null,
              item.signature || item.signatureData || null,
              item.signatureData || item.signature || null,
              item.stamp || item.stampData || null,
              item.stampData || item.stamp || null,
              item.avatar || null,
              item.fee || '70 TND',
              item.date || null,
              item.status || 'PENDING',
              item.doctorId || null,
              item.accountFinalized === true ? 1 : 0,
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        }
      } else if (collection === 'auditLogs' && action === 'insert') {
        await mysqlDb.query(
          `INSERT IGNORE INTO audit_logs (id, timestamp, tunis_time, prev_hash, hash, action, actor, resource, client_ip, status, details, compliance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            item.id,
            toMySqlDate(item.timestamp) || new Date(),
            item.tunisTime || null,
            item.prevHash || null,
            item.hash || 'hash',
            item.action,
            JSON.stringify(item.actor || {}),
            item.resource || null,
            item.clientIp || null,
            item.status || null,
            item.details || null,
            item.compliance || 'INPDP_TUNISIE_2004_63'
          ]
        );
      } else if (collection === 'doctorSubscriptions') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO doctor_subscriptions (id, doctor_id, plan_id, plan_name, billing_cycle, status, starts_at, expires_at, last_payment_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               plan_id = VALUES(plan_id),
               plan_name = VALUES(plan_name),
               billing_cycle = VALUES(billing_cycle),
               status = VALUES(status),
               starts_at = VALUES(starts_at),
               expires_at = VALUES(expires_at),
               last_payment_id = VALUES(last_payment_id),
               updated_at = VALUES(updated_at);`,
            [
              item.id,
              item.doctorId,
              item.planId,
              item.planName || null,
              item.billingCycle || 'monthly',
              item.status || 'pending',
              toMySqlDate(item.startsAt),
              toMySqlDate(item.expiresAt),
              item.lastPaymentId || null,
              toMySqlDate(item.updatedAt) || new Date()
            ]
          );
        }
      } else if (collection === 'offlinePayments') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO offline_payments (id, reference_code, doctor_id, doctor_name, doctor_email, plan_id, plan_name, billing_cycle, amount_tnd, method, transaction_ref, receipt_url, notes, status, reviewed_by, reviewed_at, rejection_reason, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               status = VALUES(status),
               reviewed_by = VALUES(reviewed_by),
               reviewed_at = VALUES(reviewed_at),
               rejection_reason = VALUES(rejection_reason);`,
            [
              item.id,
              item.referenceCode,
              item.doctorId,
              item.doctorName || null,
              item.doctorEmail || null,
              item.planId,
              item.planName || null,
              item.billingCycle || 'monthly',
              Number(item.amountTnd) || 0,
              item.method,
              item.transactionRef || null,
              item.receiptUrl || null,
              item.notes || null,
              item.status || 'pending',
              item.reviewedBy || null,
              toMySqlDate(item.reviewedAt),
              item.rejectionReason || null,
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        }
      } else if (collection === 'prescriptions') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO prescriptions (id, appointment_id, patient_id, doctor_id, medications, notes, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               medications = VALUES(medications),
               notes = VALUES(notes),
               payload = VALUES(payload);`,
            [
              item.id,
              item.appointmentId || null,
              item.patientId || null,
              item.doctorId || null,
              JSON.stringify(item.medications || item.drugs || []),
              item.notes || '',
              JSON.stringify(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM prescriptions WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'patientHealthRecords') {
        if (action === 'insert' || action === 'update') {
          const recId = item.id || `ehr-${item.patientId}`;
          await mysqlDb.query(
            `INSERT INTO patient_health_records (id, patient_id, blood_type, allergies, chronic_conditions, emergency_contact, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               blood_type = VALUES(blood_type),
               allergies = VALUES(allergies),
               chronic_conditions = VALUES(chronic_conditions),
               emergency_contact = VALUES(emergency_contact),
               payload = VALUES(payload);`,
            [
              recId,
              item.patientId,
              null, // Stored encrypted inside AES-256-GCM payload to avoid plaintext exposure in VARCHAR(16)
              encryptTextField(item.allergies || ''),
              encryptTextField(item.chronicConditions || item.chronicDiseases || ''),
              encryptJsonEnvelope(item.emergencyContact || null),
              encryptJsonEnvelope(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM patient_health_records WHERE id = ? OR patient_id = ?;`, [item.id || null, item.patientId || null]);
        }
      } else if (collection === 'medicalDocuments') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO medical_documents (id, patient_id, doctor_id, title, document_type, file_url, file_name, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               title = VALUES(title),
               document_type = VALUES(document_type),
               file_url = VALUES(file_url),
               payload = VALUES(payload);`,
            [
              item.id,
              item.patientId || null,
              item.doctorId || null,
              item.title || null,
              item.documentType || item.category || item.type || null,
              item.fileUrl || item.url || null,
              item.fileName || null,
              encryptJsonEnvelope(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM medical_documents WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'dependents') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO dependents (id, user_id, name, relationship, date_of_birth, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               name = VALUES(name),
               relationship = VALUES(relationship),
               date_of_birth = VALUES(date_of_birth),
               payload = VALUES(payload);`,
            [
              item.id,
              item.userId || item.patientId || null,
              item.name || null,
              item.relationship || item.relation || null,
              item.dateOfBirth || item.birthDate || item.dob || null,
              JSON.stringify(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM dependents WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'claims') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO claims (id, patient_id, doctor_id, appointment_id, amount, cnam_code, status, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               status = VALUES(status),
               amount = VALUES(amount),
               payload = VALUES(payload);`,
            [
              item.id,
              item.patientId || null,
              item.doctorId || null,
              item.appointmentId || null,
              String(item.amount || ''),
              item.cnamCode || null,
              item.status || 'PENDING',
              JSON.stringify(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM claims WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'revokedTokens' && action === 'insert') {
        const tokId = item.id || `rev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        await mysqlDb.query(
          `INSERT IGNORE INTO revoked_tokens (id, token, expires_at, revoked_at)
           VALUES (?, ?, ?, ?);`,
          [tokId, item.token, toMySqlDate(item.expiresAt), toMySqlDate(item.revokedAt) || new Date()]
        );
      } else if (collection === 'notifications') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO notifications (id, space, category, title, message, \`read\`, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               \`read\` = VALUES(\`read\`),
               title = VALUES(title),
               message = VALUES(message),
               payload = VALUES(payload);`,
            [
              item.id,
              item.space || 'admin',
              item.category || 'system',
              item.title || '',
              item.message || '',
              item.read ? 1 : 0,
              JSON.stringify(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM notifications WHERE id = ?;`, [item.id]);
        }
      } else if (collection === 'referralLetters') {
        if (action === 'insert' || action === 'update') {
          await mysqlDb.query(
            `INSERT INTO referral_letters (id, from_doctor_id, to_doctor_id, patient_id, patient_name, status, payload, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
               status = VALUES(status),
               payload = VALUES(payload);`,
            [
              item.id,
              item.fromDoctorId || null,
              item.toDoctorId || null,
              item.patientId || null,
              item.patientName || null,
              item.status || 'UNREAD',
              JSON.stringify(item),
              toMySqlDate(item.createdAt) || new Date()
            ]
          );
        } else if (action === 'remove') {
          await mysqlDb.query(`DELETE FROM referral_letters WHERE id = ?;`, [item.id]);
        }
      }
    } catch (err) {
      console.warn(`[MySQL Sync Error] ${collection} ${action}:`, err.message);
    }
  }

  init() {
    const isProd = process.env.NODE_ENV === 'production';
    const allowDemoSeed = !isProd || process.env.ENABLE_DEMO_SEED === 'true';
    const existing = loadJson(DB_FILE);
    if (existing && existing.doctors && existing.users) {
      this.data = existing;
      if (allowDemoSeed) {
        const adminUser = this.data.users.find(u => u.email === 'admin@sahatn.tn');
        if (!adminUser) {
          const salt = bcrypt.genSaltSync(10);
          const defaultHash = bcrypt.hashSync(process.env.INITIAL_ADMIN_PASSWORD || 'Saha2026!', salt);
          this.data.users.unshift({
            uuid: 'usr-admin',
            email: 'admin@sahatn.tn',
            passwordHash: defaultHash,
            name: 'Super Administrateur',
            role: 'SUPER_ADMIN',
            createdAt: new Date().toISOString()
          });
          this.save();
        }
      }
      if (!Array.isArray(this.data.notifications) || (allowDemoSeed && this.data.notifications.length === 0)) {
        this.data.notifications = allowDemoSeed ? getSeedData().notifications : [];
        this.save();
      }
      if (!this.data.doctorSchedules || typeof this.data.doctorSchedules !== 'object') {
        this.data.doctorSchedules = allowDemoSeed ? { 'doc-1': getDefaultDoctorSchedule('doc-1') } : {};
        this.save();
      }
      if (!Array.isArray(this.data.referralLetters)) {
        this.data.referralLetters = [];
        this.save();
      }
      if (!Array.isArray(this.data.doctorSubscriptions)) {
        this.data.doctorSubscriptions = [];
        this.save();
      }
      if (!Array.isArray(this.data.offlinePayments)) {
        this.data.offlinePayments = [];
        this.save();
      }
    } else if (allowDemoSeed) {
      console.log('🔄 Initializing fresh database with seeds...');
      this.data = getSeedData();
      if (!this.data.doctorSchedules) {
        this.data.doctorSchedules = {
          'doc-1': getDefaultDoctorSchedule('doc-1')
        };
      }
      if (!Array.isArray(this.data.doctorSubscriptions)) this.data.doctorSubscriptions = [];
      if (!Array.isArray(this.data.offlinePayments)) this.data.offlinePayments = [];
      this.save();
    } else {
      console.log('🔒 Production mode: Initializing clean empty collections (demo seeds disabled).');
      this.data = {
        users: [],
        doctors: [],
        appointments: [],
        queue: [],
        prescriptions: [],
        claims: [],
        reviews: [],
        praticienRequests: [],
        patientHealthRecords: [],
        medicalDocuments: [],
        dependents: [],
        auditLogs: [],
        revokedTokens: [],
        notifications: [],
        doctorSchedules: {},
        referralLetters: [],
        doctorSubscriptions: [],
        offlinePayments: []
      };
      this.save();
    }
  }

  save(immediate = false) {
    if (immediate) {
      if (this._saveTimer) {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
      }
      this._flush();
      return;
    }
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flushAsync();
    }, 1000);
  }

  async _flushAsync() {
    if (this._isSaving) {
      this._pendingSave = true;
      return;
    }
    this._isSaving = true;
    try {
      const dir = path.dirname(DB_FILE);
      if (!fs.existsSync(dir)) await fs.promises.mkdir(dir, { recursive: true });
      const payload = JSON.stringify(this.data);
      const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpFile, payload, 'utf8');
      await fs.promises.rename(tmpFile, DB_FILE);
    } catch (err) {
      console.error('[DB] Failed to persist data async:', err.message);
    } finally {
      this._isSaving = false;
      if (this._pendingSave) {
        this._pendingSave = false;
        this.save();
      }
    }
  }

  _flush() {
    try {
      const dir = path.dirname(DB_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmpFile, DB_FILE);
    } catch (err) {
      console.error('[DB] Failed to persist data:', err.message);
    }
  }

  get(collection) {
    return this.data[collection] !== undefined ? this.data[collection] : [];
  }

  set(collection, items) {
    this.data[collection] = items;
    this.save();
    if (collection === 'doctorSchedules' && items && typeof items === 'object' && mysqlDb.isMysqlConnected()) {
      for (const [docId, sched] of Object.entries(items)) {
        mysqlDb.query(
          `INSERT INTO doctor_schedules (doctor_id, schedule, updated_at)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE schedule = VALUES(schedule), updated_at = VALUES(updated_at);`,
          [docId, JSON.stringify(sched), new Date()]
        ).catch(err => console.warn('[MySQL Sync Error] doctorSchedules:', err.message));
      }
    }
  }

  findOne(collection, predicate) {
    return (this.data[collection] || []).find(predicate);
  }

  filter(collection, predicate) {
    return (this.data[collection] || []).filter(predicate);
  }

  insert(collection, item) {
    if (!this.data[collection]) this.data[collection] = [];
    this.data[collection].unshift(item);
    // Keep up to 5000 audit entries in memory cache (MySQL retains full immutable INPDP ledger)
    if (collection === 'auditLogs' && this.data[collection].length > 5000) {
      this.data[collection] = this.data[collection].slice(0, 5000);
    }
    this.save();
    this.syncToMysql(collection, 'insert', item);
    return item;
  }

  async insertAppointmentAtomic(item) {
    const canonicalStatus = normalizeAppointmentStatus(item.status || item.stage);
    item.status = canonicalStatus;
    item.stage = statusToLegacyStage(canonicalStatus);
    if (mysqlDb.isMysqlConnected()) {
      const normalizedDateIso = item.dateIso || item.date_iso || null;
      try {
        await mysqlDb.query(
          `INSERT INTO appointments (id, patient_id, patient_name, patient_phone, doctor_id, doctor_name, specialty, date, date_iso, time, type, fee, ticket_number, queue_position, checked_in_at, called_at, completed_at, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            item.id,
            item.patientId || null,
            item.patientName || 'Patient',
            item.patientPhone || null,
            item.doctorId,
            item.doctorName || null,
            item.specialty || null,
            item.date || null,
            normalizedDateIso,
            item.time || null,
            item.type || 'PRESENTIEL',
            item.fee || '70 TND',
            item.ticketNumber || item.ticket || null,
            item.queuePosition !== undefined && item.queuePosition !== null ? Number(item.queuePosition) : null,
            toMySqlDate(item.checkedInAt || item.checked_in_at) || null,
            toMySqlDate(item.calledAt || item.called_at) || null,
            toMySqlDate(item.completedAt || item.completed_at) || null,
            canonicalStatus,
            toMySqlDate(item.createdAt) || new Date()
          ]
        );
      } catch (err) {
        if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
          const conflictErr = new Error('SLOT_CONFLICT');
          conflictErr.code = 'SLOT_CONFLICT';
          throw conflictErr;
        }
        throw err;
      }
    }

    if (!this.data.appointments) this.data.appointments = [];
    this.data.appointments.unshift(item);
    this.save();
    return item;
  }

  update(collection, predicate, updates) {
    const items = this.data[collection] || [];
    const index = items.findIndex(predicate);
    if (index !== -1) {
      this.data[collection][index] = { ...this.data[collection][index], ...updates };
      this.save();
      this.syncToMysql(collection, 'update', this.data[collection][index]);
      return this.data[collection][index];
    }
    return null;
  }

  remove(collection, predicate) {
    const items = this.data[collection] || [];
    const before = items.length;
    const removedItem = items.find(predicate);
    this.data[collection] = items.filter(x => !predicate(x));
    const removed = before !== this.data[collection].length;
    if (removed) {
      this.save();
      if (removedItem) this.syncToMysql(collection, 'remove', removedItem);
    }
    return removed;
  }

  getDoctorSchedule(doctorId) {
    if (!doctorId) {
      return getDefaultDoctorSchedule('unknown');
    }
    if (!this.data.doctorSchedules || typeof this.data.doctorSchedules !== 'object') {
      this.data.doctorSchedules = {};
    }
    // Strict per-doctor isolation: NEVER fall back to another doctor's (e.g. doc-1) live schedule
    if (this.data.doctorSchedules[doctorId]) {
      return JSON.parse(JSON.stringify(this.data.doctorSchedules[doctorId]));
    }
    return getDefaultDoctorSchedule(doctorId);
  }

  saveDoctorSchedule(doctorId = 'doc-1', scheduleData = {}) {
    if (!this.data.doctorSchedules || typeof this.data.doctorSchedules !== 'object') {
      this.data.doctorSchedules = {};
    }
    const current = this.getDoctorSchedule(doctorId);
    const updated = {
      ...current,
      ...scheduleData,
      doctorId,
      days: {
        ...(current.days || {}),
        ...(scheduleData.days || {})
      },
      leave: scheduleData.leave !== undefined ? {
        ...(scheduleData.leave.start !== undefined ? {} : (current.leave || {})),
        ...scheduleData.leave
      } : (current.leave || { start: '', end: '', reason: '' }),
      leaves: Array.isArray(scheduleData.leaves) ? scheduleData.leaves : (current.leaves || []),
      modes: {
        ...(current.modes || {}),
        ...(scheduleData.modes || {})
      },
      updatedAt: new Date().toISOString()
    };
    this.data.doctorSchedules[doctorId] = updated;
    this.save();
    if (mysqlDb.isMysqlConnected()) {
      mysqlDb.query(
        `INSERT INTO doctor_schedules (doctor_id, schedule, updated_at)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE schedule = VALUES(schedule), updated_at = VALUES(updated_at);`,
        [doctorId, JSON.stringify(updated), new Date()]
      ).catch(err => console.warn('[MySQL Sync Error] saveDoctorSchedule:', err.message));
    }
    return updated;
  }
}

const db = new Database();
module.exports = db;
