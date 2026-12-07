/**
 * SahaTN / Maw2idi — Migrate Local JSON Data (data/database.json) to MySQL
 * Safe, idempotent upsert across all 18 relational tables.
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const mysqlDb = require('../src/config/mysql');
const { toMySqlDate } = mysqlDb;

function resolveDbFile() {
  const rootPath = path.join(__dirname, '..', '..', 'data', 'database.json');
  if (fs.existsSync(rootPath)) return rootPath;
  const localPath = path.join(__dirname, '..', 'data', 'database.json');
  if (fs.existsSync(localPath)) return localPath;
  return rootPath;
}

async function migrate(options = {}) {
  const { skipExisting = false } = options;
  const dbFile = resolveDbFile();
  if (!fs.existsSync(dbFile)) {
    throw new Error(`database.json not found at ${dbFile}`);
  }
  const data = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const insertVerb = skipExisting ? 'INSERT IGNORE INTO' : 'INSERT INTO';

  const conn = await mysqlDb.testConnection();
  if (!conn.ok) {
    throw new Error(`MySQL connection failed: ${conn.error}`);
  }
  await mysqlDb.initSchema();

  const stats = {};
  const runBatch = async (name, items, fn) => {
    let ok = 0;
    let errCount = 0;
    for (const item of items || []) {
      try {
        await fn(item);
        ok++;
      } catch (e) {
        errCount++;
        if (errCount <= 3) console.warn(`[Migrate ${name}] warn:`, e.message);
      }
    }
    stats[name] = { ok, errors: errCount };
  };

  await runBatch('users', data.users, async (u) => {
    const sql = skipExisting
      ? `INSERT IGNORE INTO users (uuid, email, password_hash, name, role, doctor_id, phone, avatar, cv_file_name, cv_file_data, signature, signature_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO users (uuid, email, password_hash, name, role, doctor_id, phone, avatar, cv_file_name, cv_file_data, signature, signature_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), name = VALUES(name), role = VALUES(role), doctor_id = VALUES(doctor_id), phone = VALUES(phone), avatar = VALUES(avatar)`;
    await mysqlDb.query(sql, [
      u.uuid, u.email, u.passwordHash || u.password_hash || '', u.name || 'Utilisateur',
      u.role || 'PATIENT', u.doctorId || u.doctor_id || null, u.phone || null, u.avatar || null,
      u.cvFileName || u.cv_file_name || null, u.cvFileData || u.cv_file_data || null,
      u.signature || null, u.signatureData || u.signature_data || null,
      toMySqlDate(u.createdAt || u.created_at) || new Date()
    ]);
  });

  await runBatch('doctors', data.doctors, async (d) => {
    const sql = skipExisting
      ? `INSERT IGNORE INTO doctors (id, uuid, name, title, specialty, specialty_fr, specialty_ar, specialty_id, city, delegation, address, phone, email, fee, cnam, cnam_reimbursement, cnam_type, cnam_code, insurance_accepted, telehealth, rating, reviews_count, review_count, avatar, cv_file_name, cv_file_data, signature, signature_data, active, account_finalized, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO doctors (id, uuid, name, title, specialty, specialty_fr, specialty_ar, specialty_id, city, delegation, address, phone, email, fee, cnam, cnam_reimbursement, cnam_type, cnam_code, insurance_accepted, telehealth, rating, reviews_count, review_count, avatar, cv_file_name, cv_file_data, signature, signature_data, active, account_finalized, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE name = VALUES(name), specialty = VALUES(specialty), city = VALUES(city), fee = VALUES(fee), cnam = VALUES(cnam), rating = VALUES(rating), active = VALUES(active), account_finalized = VALUES(account_finalized)`;
    await mysqlDb.query(sql, [
      d.id, d.uuid || d.id, d.name || 'Dr.', d.title || 'Dr.', d.specialty || d.spec || null,
      d.specialtyFr || d.specialty_fr || d.specialty || null, d.specialtyAr || d.specialty_ar || null,
      d.specialtyId || d.specialty_id || null, d.city || null, d.delegation || null, d.address || null,
      d.phone || null, d.email || null, d.fee || '70 TND', d.cnam !== false ? 1 : 0,
      d.cnamReimbursement || d.cnam_reimbursement || null, d.cnamType || d.cnam_type || null,
      d.cnamCode || d.cnam_code || null, d.insuranceAccepted !== false ? 1 : 0,
      d.telehealth === true ? 1 : 0, Number(d.rating) || 5.0, Number(d.reviewsCount || d.reviews_count) || 0,
      Number(d.reviewCount || d.review_count) || 0, d.avatar || null,
      d.cvFileName || d.cv_file_name || null, d.cvFileData || d.cv_file_data || null,
      d.signature || null, d.signatureData || d.signature_data || null,
      d.active !== false ? 1 : 0, d.accountFinalized !== false ? 1 : 0,
      toMySqlDate(d.createdAt || d.created_at) || new Date()
    ]);
  });

  await runBatch('appointments', data.appointments, async (a) => {
    const sql = skipExisting
      ? `INSERT IGNORE INTO appointments (id, patient_id, patient_name, patient_phone, doctor_id, doctor_name, specialty, date, date_iso, time, type, fee, ticket_number, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO appointments (id, patient_id, patient_name, patient_phone, doctor_id, doctor_name, specialty, date, date_iso, time, type, fee, ticket_number, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), time = VALUES(time), date = VALUES(date)`;
    await mysqlDb.query(sql, [
      a.id, a.patientId || a.patient_id || null, a.patientName || a.patient_name || null,
      a.patientPhone || a.patient_phone || null, a.doctorId || a.doctor_id || null,
      a.doctorName || a.doctor_name || null, a.specialty || null, a.date || null,
      a.dateIso || a.date_iso || null, a.time || null, a.type || 'PRESENTIEL',
      a.fee || '70 TND', a.ticketNumber || a.ticket_number || null, a.status || 'CONFIRMED',
      toMySqlDate(a.createdAt || a.created_at) || new Date()
    ]);
  });

  await runBatch('queue', data.queue, async (q) => {
    const id = q.id || q.uuid || `q-${Math.random().toString(36).slice(2, 10)}`;
    const sql = `${insertVerb} queue (id, doctor_id, ticket_number, patient_name, status, position, estimated_wait_minutes, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE status = VALUES(status), position = VALUES(position), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      id, q.doctorId || q.doctor_id || null, q.ticketNumber || q.ticket_number || q.ticket || null,
      q.patientName || q.patient_name || q.patient || null, q.status || q.stage || 'WAITING',
      Number(q.position || q.rank) || 1, Number(q.estimatedWaitMinutes || q.estimated_wait_minutes) || 15,
      JSON.stringify(q), toMySqlDate(q.createdAt || q.created_at) || new Date()
    ]);
  });

  await runBatch('patient_health_records', data.patientHealthRecords, async (r) => {
    const id = r.id || `ehr-${r.patientId || Math.random().toString(36).slice(2, 8)}`;
    const sql = `${insertVerb} patient_health_records (id, patient_id, blood_type, allergies, chronic_conditions, emergency_contact, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE blood_type = VALUES(blood_type), allergies = VALUES(allergies), chronic_conditions = VALUES(chronic_conditions), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      id, r.patientId || r.patient_id || null, r.bloodType || r.blood_type || null,
      typeof r.allergies === 'string' ? r.allergies : JSON.stringify(r.allergies || ''),
      typeof r.chronicConditions === 'string' ? r.chronicConditions : JSON.stringify(r.chronicConditions || r.chronicDiseases || ''),
      JSON.stringify(r.emergencyContact || r.emergency_contact || null), JSON.stringify(r),
      toMySqlDate(r.createdAt || r.created_at) || new Date()
    ]);
  });

  await runBatch('medical_documents', data.medicalDocuments, async (m) => {
    const sql = `${insertVerb} medical_documents (id, patient_id, doctor_id, title, document_type, file_url, file_name, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE title = VALUES(title), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      m.id, m.patientId || m.patient_id || null, m.doctorId || m.doctor_id || null,
      m.title || null, m.documentType || m.document_type || m.category || null,
      m.fileUrl || m.file_url || null, m.fileName || m.file_name || null, JSON.stringify(m),
      toMySqlDate(m.createdAt || m.created_at) || new Date()
    ]);
  });

  await runBatch('dependents', data.dependents, async (dep) => {
    const sql = `${insertVerb} dependents (id, user_id, name, relationship, date_of_birth, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE name = VALUES(name), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      dep.id, dep.userId || dep.user_id || dep.patientId || null, dep.name || null,
      dep.relationship || dep.relation || null, dep.dateOfBirth || dep.date_of_birth || dep.birthDate || null,
      JSON.stringify(dep), toMySqlDate(dep.createdAt || dep.created_at) || new Date()
    ]);
  });

  await runBatch('prescriptions', data.prescriptions, async (p) => {
    const sql = `${insertVerb} prescriptions (id, appointment_id, patient_id, doctor_id, medications, notes, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE medications = VALUES(medications), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      p.id, p.appointmentId || p.appointment_id || null, p.patientId || p.patient_id || null,
      p.doctorId || p.doctor_id || null, JSON.stringify(p.medications || p.drugs || []),
      p.notes || '', JSON.stringify(p), toMySqlDate(p.createdAt || p.created_at) || new Date()
    ]);
  });

  await runBatch('reviews', data.reviews, async (r) => {
    const sql = `${insertVerb} reviews (id, doctor_id, patient_id, patient_name, rating, comment, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE rating = VALUES(rating), comment = VALUES(comment), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      r.id, r.doctorId || r.doctor_id || null, r.patientId || r.patient_id || null,
      r.patientName || r.patient_name || r.patient || null, Number(r.rating) || 5.0,
      r.comment || '', (r.status || 'PUBLIÉ').toUpperCase(), JSON.stringify(r),
      toMySqlDate(r.createdAt || r.created_at) || new Date()
    ]);
  });

  await runBatch('praticien_requests', data.praticienRequests, async (p) => {
    const sql = `${insertVerb} praticien_requests (id, uuid, name, firstname, lastname, email, phone, postal, objet, spec, specialty_id, city, delegation, address, ordre, cnam, cv_file_name, cv_file_data, signature, signature_data, avatar, fee, date, status, doctor_id, account_finalized, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE status = VALUES(status), doctor_id = VALUES(doctor_id), account_finalized = VALUES(account_finalized)'}`;
    await mysqlDb.query(sql, [
      p.id, p.uuid || p.id, p.name || null, p.firstname || null, p.lastname || null, p.email || null,
      p.phone || null, p.postal || null, p.objet || null, p.spec || null, p.specialtyId || p.specialty_id || null,
      p.city || null, p.delegation || null, p.address || null, p.ordre || null, p.cnam ? 1 : 0,
      p.cvFileName || p.cv_file_name || null, p.cvFileData || p.cv_file_data || null,
      p.signature || null, p.signatureData || p.signature_data || null, p.avatar || null,
      p.fee || '70 TND', p.date || null, p.status || 'PENDING', p.doctorId || p.doctor_id || null,
      p.accountFinalized ? 1 : 0, toMySqlDate(p.createdAt || p.created_at) || new Date()
    ]);
  });

  await runBatch('audit_logs', data.auditLogs, async (a) => {
    await mysqlDb.query(
      `INSERT IGNORE INTO audit_logs (id, timestamp, tunis_time, prev_hash, hash, action, actor, resource, client_ip, status, details, compliance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        a.id, toMySqlDate(a.timestamp) || new Date(), a.tunisTime || a.tunis_time || null,
        a.prevHash || a.prev_hash || null, a.hash || 'hash', a.action || a.title || null,
        JSON.stringify(a.actor || {}), a.resource || null, a.clientIp || a.client_ip || null,
        a.status || null, a.details || null, a.compliance || 'INPDP_TUNISIE_2004_63'
      ]
    );
  });

  await runBatch('revoked_tokens', data.revokedTokens, async (t) => {
    const id = t.id || `rev-${Math.random().toString(36).slice(2, 10)}`;
    await mysqlDb.query(
      `INSERT IGNORE INTO revoked_tokens (id, token, expires_at, revoked_at) VALUES (?, ?, ?, ?)`,
      [id, t.token, toMySqlDate(t.expiresAt || t.expires_at), toMySqlDate(t.revokedAt || t.revoked_at) || new Date()]
    );
  });

  await runBatch('claims', data.claims, async (c) => {
    const sql = `${insertVerb} claims (id, patient_id, doctor_id, appointment_id, amount, cnam_code, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE status = VALUES(status), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      c.id, c.patientId || c.patient_id || null, c.doctorId || c.doctor_id || null,
      c.appointmentId || c.appointment_id || null, String(c.amount || ''), c.cnamCode || c.cnam_code || null,
      c.status || 'PENDING', JSON.stringify(c), toMySqlDate(c.createdAt || c.created_at) || new Date()
    ]);
  });

  await runBatch('doctor_subscriptions', data.doctorSubscriptions, async (s) => {
    const sql = `${insertVerb} doctor_subscriptions (id, doctor_id, plan_id, plan_name, billing_cycle, status, starts_at, expires_at, last_payment_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE plan_id = VALUES(plan_id), status = VALUES(status), expires_at = VALUES(expires_at)'}`;
    await mysqlDb.query(sql, [
      s.id, s.doctorId || s.doctor_id, s.planId || s.plan_id, s.planName || s.plan_name || null,
      s.billingCycle || s.billing_cycle || 'monthly', s.status || 'pending',
      toMySqlDate(s.startsAt || s.starts_at), toMySqlDate(s.expiresAt || s.expires_at),
      s.lastPaymentId || s.last_payment_id || null, toMySqlDate(s.updatedAt || s.updated_at) || new Date()
    ]);
  });

  await runBatch('offline_payments', data.offlinePayments, async (p) => {
    const sql = `${insertVerb} offline_payments (id, reference_code, doctor_id, doctor_name, doctor_email, plan_id, plan_name, billing_cycle, amount_tnd, method, transaction_ref, receipt_url, notes, status, reviewed_by, reviewed_at, rejection_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE status = VALUES(status), reviewed_by = VALUES(reviewed_by), reviewed_at = VALUES(reviewed_at)'}`;
    await mysqlDb.query(sql, [
      p.id, p.referenceCode || p.reference_code, p.doctorId || p.doctor_id,
      p.doctorName || p.doctor_name || null, p.doctorEmail || p.doctor_email || null,
      p.planId || p.plan_id, p.planName || p.plan_name || null,
      p.billingCycle || p.billing_cycle || 'monthly', Number(p.amountTnd || p.amount_tnd) || 0,
      p.method || 'RIB', p.transactionRef || p.transaction_ref || null,
      p.receiptUrl || p.receipt_url || null, p.notes || null, p.status || 'pending',
      p.reviewedBy || p.reviewed_by || null, toMySqlDate(p.reviewedAt || p.reviewed_at),
      p.rejectionReason || p.rejection_reason || null, toMySqlDate(p.createdAt || p.created_at) || new Date()
    ]);
  });

  await runBatch('notifications', data.notifications, async (n) => {
    const id = n.id || `notif-${Math.random().toString(36).slice(2, 10)}`;
    const sql = `${insertVerb} notifications (id, space, category, title, message, \`read\`, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE \`read\` = VALUES(\`read\`), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      id, n.space || 'admin', n.category || 'system', n.title || '', n.message || '',
      n.read ? 1 : 0, JSON.stringify(n), toMySqlDate(n.createdAt || n.created_at || n.timeMs) || new Date()
    ]);
  });

  await runBatch('referral_letters', data.referralLetters, async (r) => {
    const sql = `${insertVerb} referral_letters (id, from_doctor_id, to_doctor_id, patient_id, patient_name, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE status = VALUES(status), payload = VALUES(payload)'}`;
    await mysqlDb.query(sql, [
      r.id, r.fromDoctorId || r.from_doctor_id || null, r.toDoctorId || r.to_doctor_id || null,
      r.patientId || r.patient_id || null, r.patientName || r.patient_name || null,
      r.status || 'UNREAD', JSON.stringify(r), toMySqlDate(r.createdAt || r.created_at) || new Date()
    ]);
  });

  const schedEntries = Object.entries(data.doctorSchedules || {});
  await runBatch('doctor_schedules', schedEntries, async ([docId, sched]) => {
    const sql = `${insertVerb} doctor_schedules (doctor_id, schedule, updated_at) VALUES (?, ?, ?)${skipExisting ? '' : ' ON DUPLICATE KEY UPDATE schedule = VALUES(schedule), updated_at = VALUES(updated_at)'}`;
    await mysqlDb.query(sql, [docId, JSON.stringify(sched), new Date()]);
  });

  console.log('✅ [MySQL Migrate] Summary:', JSON.stringify(stats, null, 2));
  return stats;
}

if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ [MySQL Migrate] Error:', err.message);
      process.exit(1);
    });
}

module.exports = { migrate };
