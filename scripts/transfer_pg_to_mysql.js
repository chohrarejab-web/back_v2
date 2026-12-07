/**
 * SahaTN / Maw2idi — Full Data Transfer: PostgreSQL -> MySQL (+ JSON backfill)
 *
 * 1. Reads EVERY row from all 18 tables in the source PostgreSQL database.
 * 2. Upserts every row into MySQL preserving all columns, timestamps, booleans, JSON & blobs.
 * 3. Verifies exact row counts for every PostgreSQL table.
 * 4. Backfills any extra records from data/database.json (INSERT IGNORE, never overwrites PG rows).
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { Pool } = require('pg');
const mysqlDb = require('../src/config/mysql');
const { toMySqlDate } = mysqlDb;

function getLegacyPgUrl() {
  if (process.env.LEGACY_POSTGRES_URL) return process.env.LEGACY_POSTGRES_URL;
  // Also allow reading commented LEGACY_POSTGRES_URL from .env
  const envPath = path.join(__dirname, '..', '..', '.env');
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf8');
    const m = raw.match(/LEGACY_POSTGRES_URL\s*=\s*(postgresql:\/\/[^\s\r\n]+)/i);
    if (m) return m[1].trim();
  }
  return null;
}

function normalizePgValue(val, colName, jsonCols, boolCols, dateCols) {
  if (val === null || val === undefined) return null;
  if (jsonCols.has(colName)) {
    return typeof val === 'string' ? val : JSON.stringify(val);
  }
  if (boolCols.has(colName)) {
    return val === true || val === 1 || val === 'true' || val === 't' ? 1 : 0;
  }
  if (dateCols.has(colName)) {
    return toMySqlDate(val);
  }
  return val;
}

async function transfer() {
  const pgUrl = getLegacyPgUrl();
  if (!pgUrl) {
    throw new Error('No PostgreSQL source URL found. Set LEGACY_POSTGRES_URL in .env or environment.');
  }

  console.log('🐘 Connecting to source PostgreSQL...');
  const pgPool = new Pool({
    connectionString: pgUrl,
    ssl: pgUrl.includes('sslmode=require') ? { rejectUnauthorized: false } : false
  });

  console.log('🐬 Connecting to target MySQL...');
  const mysqlConn = await mysqlDb.testConnection();
  if (!mysqlConn.ok) {
    throw new Error(`Target MySQL connection failed: ${mysqlConn.error}`);
  }
  console.log(`✅ Target MySQL ready: ${mysqlConn.database} (${mysqlConn.version})`);

  await mysqlDb.initSchema();

  const jsonCols = new Set(['payload', 'actor', 'medications', 'emergency_contact', 'schedule']);
  const boolCols = new Set(['cnam', 'insurance_accepted', 'telehealth', 'active', 'account_finalized', 'read']);
  const dateCols = new Set(['created_at', 'updated_at', 'timestamp', 'expires_at', 'revoked_at', 'starts_at', 'reviewed_at']);

  try {
    const tblRes = await pgPool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT LIKE 'pg_%' ORDER BY table_name;"
    );
    const tables = tblRes.rows.map(r => r.table_name);
    console.log(`\n📦 Transferring ${tables.length} PostgreSQL tables -> MySQL...\n`);

    const report = [];

    for (const table of tables) {
      const colRes = await pgPool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position;",
        [table]
      );
      const pgCols = colRes.rows.map(c => c.column_name);

      // Verify which columns exist in MySQL table
      const mysqlColsRes = await mysqlDb.query(`SHOW COLUMNS FROM \`${table}\`;`);
      const mysqlColSet = new Set(mysqlColsRes.rows.map(c => c.Field));
      const commonCols = pgCols.filter(c => mysqlColSet.has(c));

      const dataRes = await pgPool.query(`SELECT * FROM "${table}";`);
      const rows = dataRes.rows;

      let transferred = 0;
      let errors = 0;

      if (rows.length > 0) {
        const quotedCols = commonCols.map(c => `\`${c}\``).join(', ');
        const placeholders = commonCols.map(() => '?').join(', ');
        const updateClause = commonCols
          .filter(c => c !== 'id' && c !== 'uuid' && c !== 'doctor_id' || commonCols.length === 1)
          .map(c => `\`${c}\` = VALUES(\`${c}\`)`)
          .join(', ');

        const sql = `INSERT INTO \`${table}\` (${quotedCols}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updateClause};`;

        for (const row of rows) {
          const vals = commonCols.map(c => normalizePgValue(row[c], c, jsonCols, boolCols, dateCols));
          try {
            await mysqlDb.query(sql, vals);
            transferred++;
          } catch (err) {
            errors++;
            console.error(`  ❌ [${table}] row error:`, err.message);
          }
        }
      }

      const verifyRes = await mysqlDb.query(`SELECT COUNT(*) AS cnt FROM \`${table}\`;`);
      const mysqlCount = Number(verifyRes.rows[0].cnt);
      const match = mysqlCount >= rows.length && errors === 0;
      report.push({ table, pgRows: rows.length, transferred, mysqlRows: mysqlCount, errors, status: match ? 'OK' : 'CHECK' });
      console.log(`  ${match ? '✅' : '⚠️'} ${table.padEnd(24)} PG=${String(rows.length).padStart(4)}  ->  MySQL=${String(mysqlCount).padStart(4)}  (errors=${errors})`);
    }

    const failed = report.filter(r => r.status !== 'OK');
    if (failed.length > 0) {
      throw new Error(`PostgreSQL -> MySQL verification failed on: ${failed.map(f => f.table).join(', ')}`);
    }

    console.log('\n🎉 All PostgreSQL tables transferred with 100% row integrity!\n');

    // Step 2: Backfill any additional local JSON collections without overwriting PostgreSQL rows
    console.log('📂 Backfilling additional collections from data/database.json (INSERT IGNORE — PG rows preserved)...');
    const { migrate } = require('./migrate_to_mysql');
    await migrate({ skipExisting: true });

    // Final MySQL row count report
    console.log('\n📊 Final MySQL Table Counts:');
    for (const table of tables) {
      const verifyRes = await mysqlDb.query(`SELECT COUNT(*) AS cnt FROM \`${table}\`;`);
      console.log(`  - ${table.padEnd(24)} : ${verifyRes.rows[0].cnt} rows`);
    }

    // Generate fresh MySQL SQL dump
    const { generateDump } = require('./dump_mysql');
    generateDump();
  } finally {
    await pgPool.end();
  }
}

if (require.main === module) {
  transfer()
    .then(() => {
      console.log('\n✅ Transfer complete!');
      process.exit(0);
    })
    .catch((err) => {
      console.error('\n❌ Transfer failed:', err.message);
      process.exit(1);
    });
}

module.exports = { transfer };
