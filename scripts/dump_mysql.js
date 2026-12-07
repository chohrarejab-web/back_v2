/**
 * SahaTN / Maw2idi — MySQL SQL Dump Generator
 * Generates db/sahatn_mysql_dump.sql from db/schema.sql + current data/database.json
 */
const fs = require('fs');
const path = require('path');

function esc(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  const s = typeof val === 'object' ? JSON.stringify(val) : String(val);
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function generateDump() {
  const schemaPath = path.join(__dirname, '..', 'db', 'schema.sql');
  const dumpPath = path.join(__dirname, '..', 'db', 'sahatn_mysql_dump.sql');
  const dbFile = fs.existsSync(path.join(__dirname, '..', '..', 'data', 'database.json'))
    ? path.join(__dirname, '..', '..', 'data', 'database.json')
    : path.join(__dirname, '..', 'data', 'database.json');

  let out = `-- SahaTN / Maw2idi MySQL Dump\n-- Generated: ${new Date().toISOString()}\nSET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS = 0;\n\n`;
  if (fs.existsSync(schemaPath)) {
    out += fs.readFileSync(schemaPath, 'utf8') + '\n\n';
  }

  if (fs.existsSync(dbFile)) {
    const data = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    for (const u of data.users || []) {
      out += `INSERT IGNORE INTO users (uuid, email, password_hash, name, role, doctor_id, phone) VALUES (${esc(u.uuid)}, ${esc(u.email)}, ${esc(u.passwordHash || '')}, ${esc(u.name)}, ${esc(u.role || 'PATIENT')}, ${esc(u.doctorId || null)}, ${esc(u.phone || null)});\n`;
    }
    for (const d of data.doctors || []) {
      out += `INSERT IGNORE INTO doctors (id, uuid, name, specialty, city, delegation, phone, email, fee, cnam, telehealth, rating) VALUES (${esc(d.id)}, ${esc(d.uuid || d.id)}, ${esc(d.name)}, ${esc(d.specialty)}, ${esc(d.city)}, ${esc(d.delegation)}, ${esc(d.phone)}, ${esc(d.email)}, ${esc(d.fee || '70 TND')}, ${esc(d.cnam !== false)}, ${esc(d.telehealth === true)}, ${esc(Number(d.rating) || 5.0)});\n`;
    }
    for (const a of data.appointments || []) {
      out += `INSERT IGNORE INTO appointments (id, patient_id, patient_name, doctor_id, doctor_name, specialty, date, time, type, fee, status) VALUES (${esc(a.id)}, ${esc(a.patientId)}, ${esc(a.patientName)}, ${esc(a.doctorId)}, ${esc(a.doctorName)}, ${esc(a.specialty)}, ${esc(a.date)}, ${esc(a.time)}, ${esc(a.type || 'PRESENTIEL')}, ${esc(a.fee || '70 TND')}, ${esc(a.status || 'CONFIRMED')});\n`;
    }
  }

  out += '\nSET FOREIGN_KEY_CHECKS = 1;\n';
  fs.writeFileSync(dumpPath, out, 'utf8');
  console.log(`✅ [MySQL Dump] Generated at ${dumpPath}`);
  return dumpPath;
}

if (require.main === module) {
  generateDump();
}

module.exports = { generateDump };
