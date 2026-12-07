/**
 * SahaTN / Maw2idi — Database Image AVIF Normalizer
 * Idempotently converts all database image references (local /images/*.jpg|jpeg|png,
 * Unsplash URLs, and base64 data:image/* blobs) to AVIF format across memory & PostgreSQL.
 */

const { convertDataUriToAvif } = require('./fileStorage');

function toAvifUrl(val) {
  if (!val || typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return val;

  // 1. Local static images (/images/doctor_selim.jpg or ../../images/doctor_selim.jpg -> /images/doctor_selim.avif)
  if (/(^|\/)images\/[^?]+\.(jpe?g|png|webp)$/i.test(trimmed)) {
    const filePart = trimmed.replace(/^(\.\.\/)+/, '').replace(/^\/?images\//i, '');
    return '/images/' + filePart.replace(/\.(jpe?g|png|webp)$/i, '.avif');
  }

  // 2. Unsplash external preset URLs -> request native AVIF from Unsplash CDN
  if (trimmed.includes('images.unsplash.com') && !trimmed.includes('fm=avif')) {
    return trimmed + (trimmed.includes('?') ? '&fm=avif' : '?fm=avif');
  }

  return val;
}

async function normalizeImageValue(val) {
  if (!val || typeof val !== 'string') return val;
  if (val.startsWith('data:image/') && !val.startsWith('data:image/avif')) {
    return convertDataUriToAvif(val, { maxDim: 800, quality: 58 });
  }
  return toAvifUrl(val);
}

async function migrateDatabaseImagesToAvif(db, mysqlDb) {
  if (!db || !db.data) return { updated: 0 };

  let updatedCount = 0;
  const doctorUpdates = [];
  const userUpdates = [];
  const reqUpdates = [];

  // 1. Doctors (avatar, image)
  for (const doc of db.data.doctors || []) {
    let changed = false;
    if (doc.avatar) {
      const next = await normalizeImageValue(doc.avatar);
      if (next !== doc.avatar) {
        doc.avatar = next;
        changed = true;
      }
    }
    if (doc.image) {
      const next = await normalizeImageValue(doc.image);
      if (next !== doc.image) {
        doc.image = next;
        changed = true;
      }
    }
    if (changed) {
      updatedCount++;
      doctorUpdates.push({ id: doc.id, avatar: doc.avatar || null });
    }
  }

  // 2. Users (avatar)
  for (const u of db.data.users || []) {
    if (u.avatar) {
      const next = await normalizeImageValue(u.avatar);
      if (next !== u.avatar) {
        u.avatar = next;
        updatedCount++;
        userUpdates.push({ uuid: u.uuid || u.id, avatar: u.avatar });
      }
    }
  }

  // 3. Praticien Requests (avatar)
  for (const r of db.data.praticienRequests || []) {
    if (r.avatar) {
      const next = await normalizeImageValue(r.avatar);
      if (next !== r.avatar) {
        r.avatar = next;
        updatedCount++;
        reqUpdates.push({ id: r.id, avatar: r.avatar });
      }
    }
  }

  if (updatedCount > 0) {
    db.save();

    const isConn = mysqlDb && ((mysqlDb.isMysqlConnected && mysqlDb.isMysqlConnected()) || (mysqlDb.isPostgresConnected && mysqlDb.isPostgresConnected()));
    if (isConn) {
      try {
        for (const x of doctorUpdates) {
          await mysqlDb.query(`UPDATE doctors SET avatar = ? WHERE id = ?;`, [x.avatar, x.id]);
        }
        for (const x of userUpdates) {
          await mysqlDb.query(`UPDATE users SET avatar = ? WHERE uuid = ?;`, [x.avatar, x.uuid]);
        }
        for (const x of reqUpdates) {
          await mysqlDb.query(`UPDATE praticien_requests SET avatar = ? WHERE id = ?;`, [x.avatar, x.id]);
        }
        console.log(`🖼️  [AVIF] Migrated ${updatedCount} database image record(s) to AVIF in MySQL.`);
      } catch (err) {
        console.warn('[AVIF] MySQL batch update note:', err.message);
      }
    } else {
      console.log(`🖼️  [AVIF] Migrated ${updatedCount} database image record(s) to AVIF.`);
    }
  }

  return { updated: updatedCount };
}

module.exports = {
  toAvifUrl,
  normalizeImageValue,
  migrateDatabaseImagesToAvif
};
