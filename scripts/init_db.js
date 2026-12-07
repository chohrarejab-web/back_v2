/**
 * SahaTN / Maw2idi — MySQL Database Bootstrapper
 * Creates database if missing, applies db/schema.sql, and runs data migration.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const mysql = require('mysql2/promise');
const mysqlDb = require('../src/config/mysql');

async function init() {
  const host = process.env.MYSQL_HOST || 'localhost';
  const port = parseInt(process.env.MYSQL_PORT || '3306', 10);
  const user = process.env.MYSQL_USER || 'root';
  const password = process.env.MYSQL_PASSWORD !== undefined ? process.env.MYSQL_PASSWORD : '';
  const database = process.env.MYSQL_DATABASE || 'sahatn';

  console.log(`🐬 [Init MySQL] Connecting to ${user}@${host}:${port}...`);

  const conn = await mysql.createConnection({ host, port, user, password });
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
    console.log(`✅ [Init MySQL] Database "${database}" ready.`);
  } finally {
    await conn.end();
  }

  await mysqlDb.initSchema();

  const { migrate } = require('./migrate_to_mysql');
  await migrate();
  console.log('🎉 [Init MySQL] Initialization complete!');
  process.exit(0);
}

if (require.main === module) {
  init().catch(err => {
    console.error('❌ [Init MySQL] Failed:', err.message);
    process.exit(1);
  });
}

module.exports = { init };
