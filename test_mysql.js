/**
 * SahaTN / Maw2idi — MySQL Connectivity & Health Verification Script
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysqlDb = require('./src/config/mysql');

(async () => {
  console.log('🐬 Testing MySQL connection...', mysqlDb.getConfigSummary());
  const conn = await mysqlDb.testConnection();
  if (!conn.ok) {
    console.error('❌ MySQL connection FAILED:', conn.error);
    process.exit(1);
  }
  console.log('✅ Connected:', conn);

  const tables = await mysqlDb.query('SHOW TABLES;');
  console.log(`📋 Tables (${tables.rows.length}):`);
  for (const row of tables.rows) {
    const tbl = Object.values(row)[0];
    const cnt = await mysqlDb.query(`SELECT COUNT(*) AS cnt FROM \`${tbl}\`;`);
    console.log(`  - ${tbl}: ${cnt.rows[0].cnt} rows`);
  }
  process.exit(0);
})();
