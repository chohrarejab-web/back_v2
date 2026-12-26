/**
 * Maw3idi — Automated INPDP Data Retention & Cleanup Service
 *
 * Aligns with Tunisian Organic Law No. 2004-63 (Art. 45 — Limited Data Retention):
 * - Purges expired revoked JWTs once past their natural expiry
 * - Purges read notifications older than 90 days
 * - Retains security audit logs for 365 days (1 year) and prunes older rows
 * - Purges expired in-memory password-reset OTPs & 2FA sessions
 */

const db = require('../config/database');
const mysqlDb = require('../config/mysql');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTIF_RETENTION_DAYS = Number(process.env.INPDP_NOTIF_RETENTION_DAYS || 90);
const AUDIT_RETENTION_DAYS = Number(process.env.INPDP_AUDIT_RETENTION_DAYS || 365);

let retentionTimer = null;

async function runRetentionSweep(authMaps = {}) {
  const now = Date.now();
  const stats = {
    revokedTokensPurged: 0,
    notificationsPurged: 0,
    auditLogsPurged: 0,
    expiredOtpsPurged: 0
  };

  try {
    // 1. Purge expired in-memory OTPs / 2FA sessions
    const maps = [
      authMaps.activePasswordResets,
      authMaps.verifiedResetTokens,
      authMaps.active2FASessions
    ].filter(Boolean);

    for (const m of maps) {
      if (typeof m.entries === 'function') {
        for (const [k, v] of m.entries()) {
          if (v && typeof v.expiresAt === 'number' && v.expiresAt < now) {
            m.delete(k);
            stats.expiredOtpsPurged++;
          }
        }
      }
    }

    // 2. Purge expired revoked_tokens in memory & MySQL
    const beforeRevoked = (db.data.revokedTokens || []).length;
    if (beforeRevoked > 0) {
      db.data.revokedTokens = db.data.revokedTokens.filter((t) => {
        if (!t?.expiresAt) return true;
        const exp = new Date(t.expiresAt).getTime();
        return Number.isNaN(exp) || exp > now;
      });
      stats.revokedTokensPurged = beforeRevoked - db.data.revokedTokens.length;
    }

    // 3. Purge READ notifications older than NOTIF_RETENTION_DAYS
    const notifCutoff = now - NOTIF_RETENTION_DAYS * DAY_MS;
    const beforeNotifs = (db.data.notifications || []).length;
    if (beforeNotifs > 0) {
      db.data.notifications = db.data.notifications.filter((n) => {
        if (!n || !n.read) return true;
        const ts = n.timeMs || (n.createdAt ? new Date(n.createdAt).getTime() : now);
        return Number.isNaN(ts) || ts >= notifCutoff;
      });
      stats.notificationsPurged = beforeNotifs - db.data.notifications.length;
    }

    // 4. Purge audit_logs older than AUDIT_RETENTION_DAYS
    const auditCutoff = now - AUDIT_RETENTION_DAYS * DAY_MS;
    const beforeAudits = (db.data.auditLogs || []).length;
    if (beforeAudits > 0) {
      db.data.auditLogs = db.data.auditLogs.filter((a) => {
        const ts = a?.timestamp ? new Date(a.timestamp).getTime() : now;
        return Number.isNaN(ts) || ts >= auditCutoff;
      });
      stats.auditLogsPurged = beforeAudits - db.data.auditLogs.length;
    }

    if (stats.revokedTokensPurged > 0 || stats.notificationsPurged > 0 || stats.auditLogsPurged > 0) {
      db.save();
    }

    // 5. Mirror retention cleanup directly in MySQL
    if (mysqlDb.isMysqlConnected()) {
      const notifCutoffDate = new Date(notifCutoff);
      const auditCutoffDate = new Date(auditCutoff);

      await mysqlDb.query(
        'DELETE FROM revoked_tokens WHERE expires_at IS NOT NULL AND expires_at < NOW();'
      ).catch(() => {});

      await mysqlDb.query(
        'DELETE FROM notifications WHERE `read` = 1 AND created_at < ?;',
        [notifCutoffDate]
      ).catch(() => {});

      await mysqlDb.query(
        'DELETE FROM audit_logs WHERE timestamp < ?;',
        [auditCutoffDate]
      ).catch(() => {});
    }

    const totalPurged =
      stats.revokedTokensPurged +
      stats.notificationsPurged +
      stats.auditLogsPurged +
      stats.expiredOtpsPurged;

    if (totalPurged > 0) {
      console.log(
        `🛡️ [INPDP Retention] Sweep complete: ${stats.revokedTokensPurged} expired token(s), ` +
        `${stats.notificationsPurged} old notification(s), ${stats.auditLogsPurged} old audit log(s), ` +
        `${stats.expiredOtpsPurged} expired OTP(s) purged.`
      );
    }
  } catch (err) {
    console.warn('[INPDP Retention] Sweep notice:', err.message);
  }

  return stats;
}

function startRetentionScheduler(authMaps = {}) {
  if (retentionTimer) return;
  // First sweep 60s after boot, then every 24 hours (non-blocking)
  const bootTimer = setTimeout(() => {
    runRetentionSweep(authMaps).catch(() => {});
  }, 60 * 1000);
  if (bootTimer.unref) bootTimer.unref();

  retentionTimer = setInterval(() => {
    runRetentionSweep(authMaps).catch(() => {});
  }, DAY_MS);
  if (retentionTimer.unref) retentionTimer.unref();
}

module.exports = {
  runRetentionSweep,
  startRetentionScheduler,
  NOTIF_RETENTION_DAYS,
  AUDIT_RETENTION_DAYS
};
