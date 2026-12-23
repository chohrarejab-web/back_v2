/**
 * SahaTN / Maw2idi — MySQL / MariaDB Database Client & Connection Pool
 * Enterprise Relational Storage Engine for Tunisian Healthcare System
 */

const mysql = require('mysql2/promise');
const fs = require('fs');
const path = require('path');

function getMysqlUrl() {
  const candidate = process.env.MYSQL_URL || process.env.DATABASE_URL || '';
  if (candidate && /^mysql2?:\/\//i.test(candidate.trim())) {
    return candidate.trim();
  }
  return null;
}

const connectionUrl = getMysqlUrl();

function buildPoolConfig(extra = {}) {
  const useSsl = process.env.MYSQL_SSL === 'true';
  if (connectionUrl) {
    return {
      uri: connectionUrl,
      waitForConnections: true,
      connectionLimit: parseInt(process.env.MYSQL_CONNECTION_LIMIT || '50', 10),
      queueLimit: 0,
      connectTimeout: 15000,
      charset: 'utf8mb4',
      allowPublicKeyRetrieval: true,
      ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
      ...extra
    };
  }
  return {
    host: process.env.MYSQL_HOST || 'localhost',
    port: parseInt(process.env.MYSQL_PORT || '3306', 10),
    database: process.env.MYSQL_DATABASE || 'sahatn',
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD !== undefined ? process.env.MYSQL_PASSWORD : '',
    waitForConnections: true,
    connectionLimit: parseInt(process.env.MYSQL_CONNECTION_LIMIT || '50', 10),
    queueLimit: 0,
    connectTimeout: 15000,
    charset: 'utf8mb4',
    allowPublicKeyRetrieval: true,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    ...extra
  };
}

const poolConfig = buildPoolConfig({ multipleStatements: false });

let pool = null;
let isConnected = false;
let lastError = null;

try {
  pool = mysql.createPool(poolConfig);
} catch (e) {
  lastError = e.message;
  console.warn('[MySQL] Could not create connection pool:', e.message);
}

/**
 * Convert ISO strings / Date / timestamps to JS Date (accepted natively by mysql2) or null
 */
function toMySqlDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Safely parse JSON columns (MariaDB returns JSON as string; MySQL 8 may return object)
 */
function parseJsonSafe(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/**
 * Execute parameterized query on MySQL / MariaDB
 * Returns normalized { rows, fields, rowCount, command }
 */
async function query(text, params = []) {
  if (!pool) {
    throw new Error('MySQL pool is not initialized');
  }
  const start = Date.now();
  const command = (String(text).trim().split(/\s+/)[0] || 'QUERY').toUpperCase();
  const usePrepared = Array.isArray(params) && params.length > 0 && ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(command);
  try {
    let result, fields;
    if (usePrepared) {
      try {
        [result, fields] = await pool.execute(text, params);
      } catch (psErr) {
        if (psErr && (psErr.code === 'ER_UNSUPPORTED_PS' || psErr.code === 'ER_WRONG_ARGUMENTS')) {
          [result, fields] = await pool.query(text, params);
        } else {
          throw psErr;
        }
      }
    } else {
      [result, fields] = await pool.query(text, params);
    }
    const duration = Date.now() - start;
    const isRowArray = Array.isArray(result);
    const rows = isRowArray ? result : [];
    const rowCount = isRowArray ? result.length : (result?.affectedRows ?? 0);

    if (process.env.DEBUG_SQL === 'true') {
      console.log('[MySQL] Executed query', { text, duration, rows: rowCount });
    }
    return { rows, fields: fields || [], rowCount, command };
  } catch (err) {
    console.error('[MySQL Query Error]', { text, error: err.message });
    throw err;
  }
}

/**
 * Test MySQL connectivity
 */
async function testConnection() {
  if (!pool) return { ok: false, error: 'Pool uninitialized' };
  try {
    const res = await query('SELECT NOW() AS now, DATABASE() AS db, VERSION() AS version;');
    isConnected = true;
    lastError = null;
    return {
      ok: true,
      timestamp: res.rows[0].now,
      database: res.rows[0].db,
      version: res.rows[0].version
    };
  } catch (err) {
    isConnected = false;
    lastError = err.message;
    return { ok: false, error: err.message };
  }
}

/**
 * Initialize MySQL Schema from db/schema.sql using a dedicated multi-statement connection
 */
async function initSchema() {
  const schemaPath = path.join(__dirname, '..', '..', 'db', 'schema.sql');
  if (!fs.existsSync(schemaPath)) {
    throw new Error(`Schema file not found at: ${schemaPath}`);
  }
  const sql = fs.readFileSync(schemaPath, 'utf8');
  console.log('🔄 [MySQL] Applying schema from db/schema.sql...');

  const connConfig = connectionUrl
    ? `${connectionUrl}${connectionUrl.includes('?') ? '&' : '?'}multipleStatements=true`
    : buildPoolConfig({ multipleStatements: true });

  const conn = await mysql.createConnection(connConfig);
  try {
    await conn.query(sql);

    // Safe idempotent column migrations for existing databases (stamp / stamp_data)
    const stampMigrations = [
      { table: 'doctors', column: 'stamp', def: 'LONGTEXT AFTER signature_data' },
      { table: 'doctors', column: 'stamp_data', def: 'LONGTEXT AFTER stamp' },
      { table: 'praticien_requests', column: 'stamp', def: 'LONGTEXT AFTER signature_data' },
      { table: 'praticien_requests', column: 'stamp_data', def: 'LONGTEXT AFTER stamp' },
      { table: 'users', column: 'stamp', def: 'LONGTEXT AFTER signature_data' },
      { table: 'users', column: 'stamp_data', def: 'LONGTEXT AFTER stamp' },
      { table: 'users', column: 'secretary_permissions', def: 'TEXT NULL' },
      { table: 'users', column: 'account_status', def: "VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'" },
      { table: 'appointments', column: 'queue_position', def: 'INT NULL' },
      { table: 'appointments', column: 'checked_in_at', def: 'DATETIME(3) NULL' },
      { table: 'appointments', column: 'called_at', def: 'DATETIME(3) NULL' },
      { table: 'appointments', column: 'completed_at', def: 'DATETIME(3) NULL' },
      { table: 'appointments', column: 'payment_status', def: 'VARCHAR(20) NULL' },
      { table: 'appointments', column: 'amount_paid', def: 'DECIMAL(10,2) NOT NULL DEFAULT 0' },
      { table: 'appointments', column: 'remaining_amount', def: 'DECIMAL(10,2) NOT NULL DEFAULT 0' },
      { table: 'appointments', column: 'payment_due_date', def: 'DATE NULL' }
    ];
    for (const mig of stampMigrations) {
      const [cols] = await conn.query(
        'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?;',
        [mig.table, mig.column]
      );
      if (!cols || cols.length === 0) {
        await conn.query(`ALTER TABLE \`${mig.table}\` ADD COLUMN \`${mig.column}\` ${mig.def};`);
        console.log(`✅ [MySQL] Added column ${mig.table}.${mig.column}`);
      }
    }

    // Normalize legacy appointment statuses to the 4 canonical cabinet states (+ ANNULE)
    await conn.query(`
      UPDATE appointments
         SET status = CASE
           WHEN UPPER(TRIM(COALESCE(status, ''))) IN ('CONFIRMED', 'CONFIRME', 'PENDING', 'SCHEDULED', 'BOOKED', 'NOT_ON_CABINE', '') THEN 'NOT_ON_CABINET'
           WHEN UPPER(TRIM(status)) IN ('WAITING', 'EN_ATTENTE', 'ON_ATTENDE', 'ON_ATTENTE', 'SALLE_D_ATTENTE', 'ARRIVE', 'ARRIVED') THEN 'EN_ATTENTE'
           WHEN UPPER(TRIM(status)) IN ('IN_CONSULTATION', 'EN_CONSULTATION', 'IN_PROGRESS', 'EN_BUREAU', 'ON_BUREAU') THEN 'EN_BUREAU'
           WHEN UPPER(TRIM(status)) IN ('COMPLETED', 'TERMINE', 'TERMINÉ', 'DONE', 'FINISHED') THEN 'TERMINE'
           WHEN UPPER(TRIM(status)) IN ('CANCELLED', 'CANCELED', 'ANNULE', 'ANNULÉ') THEN 'ANNULE'
           ELSE 'NOT_ON_CABINET'
         END
       WHERE status IS NULL
          OR status NOT IN ('NOT_ON_CABINET', 'EN_ATTENTE', 'EN_BUREAU', 'TERMINE', 'ANNULE');
    `);

    // Drop legacy standalone `queue` table now that waiting room & bureau states live directly on `appointments`
    await conn.query('DROP TABLE IF EXISTS `queue`;');
    console.log('✅ [MySQL] Unified queue into appointments & dropped legacy `queue` table.');

    // Ensure checkout_handoffs table exists for real-time Doctor -> Secretary billing handoff
    await conn.query(`
      CREATE TABLE IF NOT EXISTS checkout_handoffs (
        id VARCHAR(80) PRIMARY KEY,
        doctor_id VARCHAR(80) NOT NULL,
        appointment_id VARCHAR(120) NULL,
        patient_name VARCHAR(200) NOT NULL,
        patient_phone VARCHAR(60) NULL,
        acte VARCHAR(255) NULL,
        base_fee DECIMAL(10,2) NOT NULL DEFAULT 0,
        extra_acts TEXT NULL,
        total DECIMAL(10,2) NOT NULL DEFAULT 0,
        cnam TINYINT(1) NOT NULL DEFAULT 0,
        part_cnam DECIMAL(10,2) NOT NULL DEFAULT 0,
        part_patient DECIMAL(10,2) NOT NULL DEFAULT 0,
        is_free_control TINYINT(1) NOT NULL DEFAULT 0,
        note_for_secretary TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        payment_mode VARCHAR(50) NULL,
        created_by VARCHAR(150) NULL,
        collected_by VARCHAR(150) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        collected_at DATETIME NULL,
        INDEX idx_checkout_doctor_status (doctor_id, status),
        INDEX idx_checkout_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const checkoutMigrations = [
      'ALTER TABLE checkout_handoffs ADD COLUMN amount_paid DECIMAL(10,2) NOT NULL DEFAULT 0',
      'ALTER TABLE checkout_handoffs ADD COLUMN remaining_amount DECIMAL(10,2) NOT NULL DEFAULT 0',
      'ALTER TABLE checkout_handoffs ADD COLUMN payment_due_date DATE NULL'
    ];
    for (const stmt of checkoutMigrations) {
      try {
        await conn.query(stmt);
      } catch (e) {
        if (!e || (e.code !== 'ER_DUP_FIELDNAME' && e.errno !== 1060)) {
          console.warn('[MySQL] checkout_handoffs migration note:', e.message);
        }
      }
    }

    // Ensure appointment_payments table exists for Partial Payments (Acompte & Solde / Installments)
    await conn.query(`
      CREATE TABLE IF NOT EXISTS appointment_payments (
        id VARCHAR(80) PRIMARY KEY,
        appointment_id VARCHAR(120) NOT NULL,
        doctor_id VARCHAR(80) NOT NULL,
        patient_id VARCHAR(120) NULL,
        patient_name VARCHAR(200) NULL,
        amount DECIMAL(10,2) NOT NULL DEFAULT 0,
        payment_mode VARCHAR(50) NOT NULL DEFAULT 'Espèces',
        received_by_id VARCHAR(120) NULL,
        received_by_name VARCHAR(150) NOT NULL DEFAULT 'Secrétariat',
        received_by_role VARCHAR(30) NOT NULL DEFAULT 'SECRETARY',
        note TEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_apt_pay_appointment (appointment_id),
        INDEX idx_apt_pay_doctor_created (doctor_id, created_at),
        INDEX idx_apt_pay_collector (doctor_id, received_by_name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Ensure cabinet_intercom table exists for Doctor <-> Secretary/Nurse tasks & intercom chat
    await conn.query(`
      CREATE TABLE IF NOT EXISTS cabinet_intercom (
        id VARCHAR(80) PRIMARY KEY,
        doctor_id VARCHAR(80) NOT NULL,
        kind VARCHAR(20) NOT NULL DEFAULT 'TASK',
        sender_role VARCHAR(30) NOT NULL DEFAULT 'DOCTOR',
        sender_name VARCHAR(150) NULL,
        patient_name VARCHAR(200) NULL,
        patient_phone VARCHAR(60) NULL,
        appointment_id VARCHAR(120) NULL,
        presets TEXT NULL,
        message TEXT NULL,
        timing VARCHAR(30) NULL DEFAULT 'AFTER',
        priority VARCHAR(20) NOT NULL DEFAULT 'NORMAL',
        status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        secretary_note TEXT NULL,
        completed_by VARCHAR(150) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME NULL,
        edited_at DATETIME NULL,
        deleted_at DATETIME NULL,
        INDEX idx_intercom_doctor_created (doctor_id, created_at),
        INDEX idx_intercom_doctor_status (doctor_id, kind, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const intercomMigrations = [
      'ALTER TABLE cabinet_intercom ADD COLUMN edited_at DATETIME NULL',
      'ALTER TABLE cabinet_intercom ADD COLUMN deleted_at DATETIME NULL'
    ];
    for (const stmt of intercomMigrations) {
      try {
        await conn.query(stmt);
      } catch (e) {
        if (!e || (e.code !== 'ER_DUP_FIELDNAME' && e.errno !== 1060)) {
          console.warn('[MySQL] cabinet_intercom migration note:', e.message);
        }
      }
    }
  } finally {
    await conn.end();
  }
  console.log('✅ [MySQL] Schema applied successfully.');
  return true;
}

module.exports = {
  pool,
  query,
  testConnection,
  initSchema,
  toMySqlDate,
  parseJsonSafe,
  isMysqlConnected: () => isConnected,
  isPostgresConnected: () => isConnected, // Legacy compatibility alias
  getLastError: () => lastError,
  getConfigSummary: () => ({
    host: connectionUrl ? 'connectionUrl' : (poolConfig.host || 'localhost'),
    port: connectionUrl ? 3306 : (poolConfig.port || 3306),
    database: connectionUrl ? 'from_url' : (poolConfig.database || 'sahatn'),
    user: connectionUrl ? 'from_url' : (poolConfig.user || 'root'),
    hasUrl: Boolean(connectionUrl)
  })
};
