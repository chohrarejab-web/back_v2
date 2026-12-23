const express = require('express');
const db = require('../config/database');
const { verifyToken, requireRole } = require('../middleware/auth');
const pushService = require('../services/push.service');

const router = express.Router();

// Admin bell strictly receives only new doctor (praticien) join requests
function isNewDoctorAdminNotif(n) {
  if (!n) return false;
  if (n.space !== 'admin') return false;
  if (n.category === 'praticien_new') return true;
  return /nouvelle demande praticien/i.test(String(n.title || ''));
}

// Helper to push a notification from any backend route and broadcast live via Socket.io
function broadcastNotification(io, {
  space = 'all',
  icon = '🔔',
  title = '',
  message = '',
  category = 'system',
  actionUrl = null,
  doctorId = null,
  doctorName = null,
  patientId = null,
  patientName = null,
  userId = null,
  campaignId = null
}) {
  const now = new Date();
  const timeMs = Date.now();
  const timeStr = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const dateStr = now.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const timeWithSec = now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  const newNotif = {
    id: 'notif-' + timeMs + '-' + Math.floor(Math.random() * 1000),
    space: space || 'all',
    category: category || 'system',
    icon: icon || '🔔',
    title: title || 'Nouvelle notification',
    message: message || '',
    timestamp: "Aujourd'hui " + timeStr,
    exactTime: timeStr,
    fullTimestamp: dateStr + ' à ' + timeWithSec,
    timeMs: timeMs,
    createdAt: now.toISOString(),
    read: false,
    actionUrl: actionUrl || null,
    doctorId: doctorId || null,
    doctorName: doctorName || null,
    patientId: patientId || null,
    patientName: patientName || null,
    userId: userId || null,
    campaignId: campaignId || null
  };

  if (!db.data.notifications) {
    db.data.notifications = [];
  }
  db.data.notifications.unshift(newNotif);
  db.save();

  if (io) {
    // Targeted room emission strictly per actor/space (avoids 1000-user broadcast storms
    // and keeps the Admin room strictly limited to new praticien join requests)
    if (space === 'doctor' && doctorId) {
      io.to(`doctor:${doctorId}`).to(`cabinet:${doctorId}`).emit('notif:new', newNotif);
      io.to(`doctor:${doctorId}`).to(`cabinet:${doctorId}`).emit('notif:broadcast', newNotif);
    } else if (space === 'patient' && (patientId || userId)) {
      const pid = patientId || userId;
      io.to(`patient:${pid}`).emit('notif:new', newNotif);
      io.to(`patient:${pid}`).emit('notif:broadcast', newNotif);
    } else if (space === 'patient' && doctorId) {
      // Doctor-scoped patient alert (delay, queue update, cabinet broadcast): deliver to every active patient of this doctor
      const activePids = pushService.resolveDoctorActivePatientIds(doctorId);
      if (activePids.length > 0) {
        let emitter = io.to(`patient:${activePids[0]}`);
        for (let i = 1; i < activePids.length; i++) {
          emitter = emitter.to(`patient:${activePids[i]}`);
        }
        emitter.emit('notif:new', newNotif);
        emitter.emit('notif:broadcast', newNotif);
      }
    } else if ((space === 'secretaire' || space === 'secretary') && doctorId) {
      io.to(`doctor:${doctorId}`).to(`secretaire:${doctorId}`).emit('notif:new', newNotif);
      io.to(`doctor:${doctorId}`).to(`secretaire:${doctorId}`).emit('notif:broadcast', newNotif);
    } else if (space === 'all' || space === 'public') {
      io.emit('notif:new', newNotif);
      io.emit('notif:broadcast', newNotif);
    } else if (space === 'admin') {
      // Admin only receives live notifications for new doctor (praticien) requests
      if (isNewDoctorAdminNotif(newNotif)) {
        io.to('admin').emit('notif:new', newNotif);
        io.to('admin').emit('notif:broadcast', newNotif);
      }
    }
  }

  // Trigger background Firebase Cloud Messaging (FCM) push to logged-in mobile devices
  pushService.sendPushForNotification(newNotif).catch((err) => {
    console.warn('[FCM] sendPushForNotification error:', err?.message || err);
  });

  return newNotif;
}

// GET /api/notifications/push-status - Diagnostic check for FCM readiness & registered devices
router.get('/push-status', verifyToken, async (req, res) => {
  try {
    const userId = req.user?.uuid || req.user?.id || null;
    const doctorId = req.user?.doctorId || req.query?.doctorId || null;
    const status = await pushService.getPushStatus({ userId, doctorId });
    return res.json({ success: true, ...status });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/notifications/register-device - Register phone FCM token for logged-in user/doctor
router.post('/register-device', verifyToken, async (req, res) => {
  try {
    const fcmToken = String(req.body?.fcmToken || '').trim();
    if (!fcmToken || fcmToken.length < 20) {
      return res.status(400).json({ success: false, message: 'Jeton FCM invalide.' });
    }
    const userId = req.user?.uuid || req.user?.id;
    const role = (req.user?.role || 'PATIENT').toUpperCase();
    const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
    // SECURITY: Never let a patient register their device under another doctor's doctorId
    const doctorId = isAdmin
      ? (req.body?.doctorId || req.user?.doctorId || null)
      : (req.user?.doctorId || null);
    const lang = req.body?.lang === 'ar' ? 'ar' : 'fr';
    const platform = String(req.body?.platform || 'android').slice(0, 32);

    await pushService.registerDeviceToken({ fcmToken, userId, role, doctorId, lang, platform });
    return res.json({ success: true, message: 'Appareil enregistré pour les notifications push.' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/notifications/register-device - Unregister phone FCM token on logout
router.delete('/register-device', verifyToken, async (req, res) => {
  try {
    const fcmToken = req.body?.fcmToken ? String(req.body.fcmToken).trim() : null;
    const userId = req.user?.uuid || req.user?.id;
    await pushService.unregisterDeviceToken({ fcmToken, userId });
    return res.json({ success: true, message: 'Notifications push désactivées sur cet appareil.' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/notifications - Fetch synchronized notifications (Requires authentication + strict tenant isolation)
router.get('/', verifyToken, (req, res) => {
  try {
    const { category, unread } = req.query;
    const role = (req.user?.role || '').toUpperCase();
    const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
    const isStaff = isAdmin || role === 'DOCTOR' || role === 'PRATICIEN' || role === 'SECRETARY' || role === 'SECRETAIRE';
    const callerUid = req.user?.uuid || req.user?.id;

    let space = req.query.space;
    let doctorId = req.query.doctorId;
    let doctorName = req.query.doctorName;
    let patientId = req.query.patientId;
    let userId = req.query.userId;

    if (space === 'admin' && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Accès réservé aux administrateurs.' });
    }

    // SECURITY (IDOR): Non-admin callers may ONLY query their own tenant scope
    if (!isAdmin) {
      if (isStaff) {
        doctorId = req.user?.doctorId || null;
        doctorName = req.user?.name || '';
        patientId = callerUid;
        userId = callerUid;
        if (!space || space === 'all') space = 'doctor';
      } else {
        if (space === 'doctor' || space === 'secretaire') {
          return res.status(403).json({ success: false, error: 'IDOR_ACCESS_DENIED', message: 'Accès réservé aux praticiens.' });
        }
        space = 'patient';
        doctorId = null;
        doctorName = null;
        patientId = callerUid;
        userId = callerUid;
      }
    }
    let list = db.data.notifications || [];

    if (space === 'admin' || (isAdmin && category === 'praticien_new')) {
      // Admin notification bell strictly shows only new praticien (doctor) requests
      list = list.filter(isNewDoctorAdminNotif);
    } else {
      if (space && space !== 'all') {
        list = list.filter(n => n.space === space || n.space === 'public' || n.space === 'all');
      }
      if (category && category !== 'all') {
        list = list.filter(n => n.category === category);
      }
    }
    if (unread === 'true') {
      list = list.filter(n => !n.read);
    }

    // Specific doctor actor filtering: Never leak notifications belonging to other doctors or pre-signup legacy items!
    if (space === 'doctor' || space === 'secretaire' || doctorId || doctorName) {
      const activeDocId = doctorId || null;
      const activeDocName = (doctorName || '').toLowerCase().replace(/^(dr\.?|docteur)\s*/i, '').trim();

      // Determine account creation / clear cutoff so brand-new doctors start clean
      const staffUser = (db.data.users || []).find(u => u.uuid === callerUid || u.id === callerUid || (activeDocId && u.doctorId === activeDocId));
      const docRecord = activeDocId ? (db.data.doctors || []).find(d => String(d.id) === String(activeDocId)) : null;
      const clearedAtMs = staffUser?.notifsClearedAt ? new Date(staffUser.notifsClearedAt).getTime() : 0;
      const createdAtRaw = staffUser?.createdAt || staffUser?.created_at || docRecord?.createdAt || docRecord?.created_at || null;
      const accountCreatedMs = createdAtRaw ? (new Date(createdAtRaw).getTime() - 60000) : 0; // 60s grace window for signup welcome notifs
      const cutoffMs = Math.max(clearedAtMs, accountCreatedMs);

      if (activeDocId || activeDocName) {
        list = list.filter(n => {
          const nTimeMs = n.timeMs || (n.createdAt ? new Date(n.createdAt).getTime() : 0);

          // Drop notifications created before this doctor's account existed (or before they cleared history)
          if (cutoffMs > 0 && nTimeMs > 0 && nTimeMs < cutoffMs) {
            return false;
          }

          // Reject orphaned legacy test notifications
          if (n.title && /test notification/i.test(n.title)) {
            return false;
          }

          // If notification explicitly has another doctor's ID, reject immediately
          if (n.doctorId && activeDocId && String(n.doctorId) !== String(activeDocId)) {
            return false;
          }

          // If notification explicitly has another doctor's name, reject immediately
          if (n.doctorName && activeDocName) {
            const nDoc = n.doctorName.toLowerCase().replace(/^(dr\.?|docteur)\s*/i, '').trim();
            if (nDoc && !nDoc.includes(activeDocName) && !activeDocName.includes(nDoc)) {
              return false;
            }
          }

          // In doctor/secretaire space, any doctor-scoped notification MUST explicitly belong to this doctor
          if (n.space === 'doctor' || n.space === 'secretaire') {
            if (!n.doctorId && !n.doctorName) {
              return false;
            }
          }

          // Exclude welcome/activation messages intended for other doctors
          if (n.title === 'Compte Praticien Activé' || (n.message && n.message.includes('Bienvenue Dr.'))) {
            const msg = (n.message || '').toLowerCase();
            if (activeDocName && !msg.includes(activeDocName)) {
              return false;
            }
            if (activeDocId && n.doctorId && String(n.doctorId) !== String(activeDocId)) {
              return false;
            }
          }

          return true;
        });
      } else {
        // If doctor identity is unspecified, do not leak private doctor activations or doctor-specific RDVs
        list = list.filter(n => {
          if (n.doctorId) return false;
          if (n.space === 'doctor' || n.space === 'secretaire') return false;
          if (n.title && /test notification/i.test(n.title)) return false;
          return true;
        });
      }
    }

    // Specific patient actor filtering:
    if (space === 'patient' && (patientId || userId)) {
      const pid = patientId || userId;
      const patientUser = (db.data.users || []).find(u => u.uuid === pid || u.id === pid);
      const clearedAtMs = patientUser?.notifsClearedAt ? new Date(patientUser.notifsClearedAt).getTime() : 0;
      const createdAtRaw = patientUser?.createdAt || patientUser?.created_at || null;
      const userCreatedAtMs = createdAtRaw ? new Date(createdAtRaw).getTime() : 0;
      const cutoffMs = Math.max(clearedAtMs, userCreatedAtMs);

      // Doctor IDs this patient actually has appointments with (so they don't get unrelated doctor delay spam)
      const myDoctorIds = new Set(
        (db.data.appointments || [])
          .filter(a => a.patientId === pid || a.bookerId === pid)
          .map(a => String(a.doctorId || a.doctor_id || ''))
          .filter(Boolean)
      );

      list = list.filter(n => {
        if (n.patientId && n.patientId !== pid) return false;
        if (n.userId && n.userId !== pid) return false;

        // Broadcast notifications (no explicit patientId/userId)
        if (!n.patientId && !n.userId) {
          // Never show notifications created before the user's account existed (or before they cleared history)
          let nMs = n.timeMs;
          if (!nMs && (n.createdAt || n.created_at)) nMs = new Date(n.createdAt || n.created_at).getTime();
          if (cutoffMs > 0 && (!nMs || nMs <= cutoffMs)) return false;

          // Only show doctor delay broadcasts if the patient actually has an appointment with that doctor
          const isDelayBroadcast = Boolean(n.doctorId) || /retard|تأخير/i.test(String(n.title || ''));
          if (isDelayBroadcast) {
            if (!n.doctorId || !myDoctorIds.has(String(n.doctorId))) return false;
          }
        }
        return true;
      });

      // Guarantee a brand-new account that hasn't cleared history sees 1 clean Welcome notification
      if (list.length === 0 && clearedAtMs === 0) {
        const welcomeNotif = {
          id: `notif-welcome-${pid}`,
          space: 'patient',
          category: 'system',
          type: 'INFO',
          patientId: pid,
          userId: pid,
          title: 'Bienvenue sur Maw3idi !',
          message: 'Votre compte patient est prêt. Réservez votre premier rendez-vous médical en ligne en toute simplicité.',
          read: false,
          createdAt: createdAtRaw || new Date().toISOString(),
          timeMs: userCreatedAtMs || Date.now()
        };
        list = [welcomeNotif];
      }
    }

    const unreadCount = list.reduce((acc, n) => acc + (n.read ? 0 : 1), 0);

    // Cap returned notifications to prevent O(N) serialization/formatting spikes under 1000+ concurrent users
    const requestedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 500) : 100;
    const slicedList = list.slice(0, limit);

    // Hoist date comparisons & fast formatting outside loop (avoids 4x Intl.DateTimeFormat per item)
    const FR_SHORT_MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
    const now = new Date();
    const nowY = now.getFullYear();
    const nowM = now.getMonth();
    const nowD = now.getDate();
    const yesterday = new Date(nowY, nowM, nowD - 1);
    const yY = yesterday.getFullYear();
    const yM = yesterday.getMonth();
    const yD = yesterday.getDate();
    const pad2 = (v) => (v < 10 ? '0' + v : String(v));

    const enrichedList = slicedList.map(n => {
      let ms = n.timeMs;
      if (!ms && n.id) {
        const m = n.id.match(/notif-(\d+)/);
        if (m) ms = Number(m[1]);
      }
      if (!ms && n.createdAt) {
        const t = new Date(n.createdAt).getTime();
        if (!isNaN(t)) ms = t;
      }
      if (!ms) return n;

      const d = new Date(ms);
      if (isNaN(d.getTime())) return n;

      const dY = d.getFullYear();
      const dM = d.getMonth();
      const dD = d.getDate();
      const hh = pad2(d.getHours());
      const mm = pad2(d.getMinutes());
      const ss = pad2(d.getSeconds());
      const timeStr = `${hh}:${mm}`;
      const timeWithSec = `${hh}:${mm}:${ss}`;
      const fullDateStr = `${pad2(dD)}/${pad2(dM + 1)}/${dY}`;

      let computedTimestamp;
      if (dY === nowY && dM === nowM && dD === nowD) {
        computedTimestamp = `Aujourd'hui ${timeStr}`;
      } else if (dY === yY && dM === yM && dD === yD) {
        computedTimestamp = `Hier ${timeStr}`;
      } else {
        computedTimestamp = `${pad2(dD)} ${FR_SHORT_MONTHS[dM]} ${timeStr}`;
      }

      return {
        ...n,
        timeMs: ms,
        exactTime: timeStr,
        fullTimestamp: `${fullDateStr} à ${timeWithSec}`,
        timestamp: computedTimestamp
      };
    });

    res.json({
      success: true,
      count: enrichedList.length,
      totalCount: list.length,
      unreadCount,
      data: enrichedList,
      notifications: enrichedList
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération des notifications: ' + err.message });
  }
});

// POST /api/notifications - Create and broadcast notification (Staff/Admin only)
router.post('/', verifyToken, requireRole('DOCTOR', 'PRATICIEN', 'SECRETAIRE', 'SECRETARY', 'ADMIN', 'SUPER_ADMIN'), (req, res) => {
  try {
    const { space, category, icon, title, message, actionUrl, doctorId, doctorName, patientId, patientName, userId } = req.body;
    if (!title) {
      return res.status(400).json({ success: false, message: 'Le titre de la notification est requis.' });
    }

    const io = req.app.get('io');
    const newNotif = broadcastNotification(io, { space, category, icon, title, message, actionUrl, doctorId, doctorName, patientId, patientName, userId });

    res.status(201).json({
      success: true,
      message: 'Notification créée et diffusée en temps réel.',
      notification: newNotif
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur lors de la création de la notification: ' + err.message });
  }
});

function canAccessNotification(user, target) {
  if (!user || !target) return false;
  const role = String(user.role || '').toUpperCase();
  if (role === 'ADMIN' || role === 'SUPER_ADMIN') return true;
  const uid = String(user.uuid || user.id || '');
  const docId = user.doctorId ? String(user.doctorId) : null;
  if (target.space === 'doctor' || target.space === 'secretaire') {
    return Boolean(docId && target.doctorId && String(target.doctorId) === docId);
  }
  if (target.space === 'patient') {
    if (target.patientId && String(target.patientId) === uid) return true;
    if (target.userId && String(target.userId) === uid) return true;
    return !target.patientId && !target.userId;
  }
  return target.space === 'public' || target.space === 'all';
}

// PATCH /api/notifications/:id/read - Mark single notification as read or unread (Authenticated + Ownership)
router.patch('/:id/read', verifyToken, (req, res) => {
  try {
    const { id } = req.params;
    const read = req.body?.read !== undefined ? Boolean(req.body.read) : true;
    const list = db.data.notifications || [];
    const target = list.find(n => n.id === id);

    if (target) {
      if (!canAccessNotification(req.user, target)) {
        return res.status(403).json({ success: false, error: 'IDOR_ACCESS_DENIED', message: 'Accès non autorisé à cette notification.' });
      }
      target.read = read;
      db.save();
      db.syncToPostgres('notifications', 'update', target);

      const io = req.app.get('io');
      if (io) {
        const payload = { action: 'read', id, read };
        if (target.doctorId) io.to(`doctor:${target.doctorId}`).emit('notif:update', payload);
        else if (target.patientId || target.userId) io.to(`patient:${target.patientId || target.userId}`).emit('notif:update', payload);
        else io.to('admin').emit('notif:update', payload);
      }
      return res.json({ success: true, message: read ? 'Notification marquée comme lue.' : 'Notification marquée comme non lue.' });
    }

    res.status(404).json({ success: false, message: 'Notification introuvable.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur: ' + err.message });
  }
});

// POST /api/notifications/mark-all-read - Mark all notifications as read or unread (Authenticated + Tenant-Scoped)
router.post(['/mark-all-read', '/mark-all-unread'], verifyToken, (req, res) => {
  try {
    const isUnreadRoute = req.path.includes('unread');
    const read = req.body?.read !== undefined ? Boolean(req.body.read) : !isUnreadRoute;
    const role = (req.user?.role || '').toUpperCase();
    const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
    const isStaff = isAdmin || role === 'DOCTOR' || role === 'PRATICIEN' || role === 'SECRETARY' || role === 'SECRETAIRE';
    const callerUid = req.user?.uuid || req.user?.id;

    const space = isAdmin ? req.body?.space : (isStaff ? 'doctor' : 'patient');
    const doctorId = isAdmin ? req.body?.doctorId : (isStaff ? (req.user?.doctorId || null) : null);
    const doctorName = isAdmin ? req.body?.doctorName : (isStaff ? (req.user?.name || '') : '');
    const patientId = isAdmin ? (req.body?.patientId || callerUid) : callerUid;
    const list = db.data.notifications || [];

    const activeDocName = (doctorName || '').toLowerCase().replace(/^(dr\.?|docteur)\s*/i, '').trim();

    const updatedIds = [];
    list.forEach(n => {
      if (space === 'admin') {
        if (!isNewDoctorAdminNotif(n)) return;
      } else {
        const spaceMatch = !space || space === 'all' || n.space === 'all' || n.space === 'public' || n.space === space;
        if (!spaceMatch) return;
      }

      if (space === 'doctor' && (doctorId || activeDocName)) {
        if (n.doctorId && doctorId && n.doctorId !== doctorId) return;
        if (n.doctorName && activeDocName) {
          const nDoc = n.doctorName.toLowerCase().replace(/^(dr\.?|docteur)\s*/i, '').trim();
          if (nDoc && !nDoc.includes(activeDocName) && !activeDocName.includes(nDoc)) return;
        }
        if (n.title === 'Compte Praticien Activé' || (n.message && n.message.includes('Bienvenue Dr.'))) {
          const msg = (n.message || '').toLowerCase();
          if (activeDocName && !msg.includes(activeDocName)) return;
          if (doctorId && n.doctorId && n.doctorId !== doctorId) return;
        }
      }

      if (space === 'patient' && patientId) {
        if (n.patientId && n.patientId !== patientId) return;
        if (n.userId && n.userId !== patientId) return;
      }

      if (n.read !== read) {
        n.read = read;
        if (n.id) updatedIds.push(n.id);
      }
    });
    db.save();

    // Single batch MySQL parameterized update instead of N queries
    if (updatedIds.length > 0 && db.isMysqlConnected && db.isMysqlConnected()) {
      const placeholders = updatedIds.map(() => '?').join(', ');
      db.query(
        `UPDATE notifications SET \`read\` = ? WHERE id IN (${placeholders});`,
        [read ? 1 : 0, ...updatedIds]
      ).catch(err => console.warn('[MySQL Batch Sync] notifications markAllRead:', err.message));
    }

    const io = req.app.get('io');
    if (io) {
      const payload = { action: read ? 'markAllRead' : 'markAllUnread', space: space || 'all', doctorId, patientId, read };
      if (space === 'doctor' && doctorId) io.to(`doctor:${doctorId}`).emit('notif:update', payload);
      else if (space === 'patient' && patientId) io.to(`patient:${patientId}`).emit('notif:update', payload);
      else io.to('admin').emit('notif:update', payload);
    }

    res.json({ success: true, message: read ? 'Toutes les notifications ont été marquées comme lues.' : 'Toutes les notifications ont été marquées comme non lues.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur: ' + err.message });
  }
});

// DELETE /api/notifications/:id - Delete single notification (Authenticated + Ownership)
router.delete('/:id', verifyToken, (req, res) => {
  try {
    const { id } = req.params;
    let list = db.data.notifications || [];
    const target = list.find(n => n.id === id);
    if (!target) {
      return res.status(404).json({ success: false, message: 'Notification introuvable.' });
    }
    if (!canAccessNotification(req.user, target)) {
      return res.status(403).json({ success: false, error: 'IDOR_ACCESS_DENIED', message: 'Accès non autorisé à cette notification.' });
    }
    const beforeCount = list.length;
    list = list.filter(n => n.id !== id);

    if (list.length !== beforeCount) {
      db.data.notifications = list;
      db.save();

      const io = req.app.get('io');
      if (io) {
        io.emit('notif:update', { action: 'delete', id });
        io.emit('notif:sync', { action: 'delete', id });
      }
      return res.json({ success: true, message: 'Notification supprimée avec succès.' });
    }

    res.status(404).json({ success: false, message: 'Notification introuvable.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur: ' + err.message });
  }
});

// DELETE /api/notifications - Clear notifications for space (Authenticated + Tenant-Scoped)
router.delete('/', verifyToken, (req, res) => {
  try {
    const role = (req.user?.role || '').toUpperCase();
    const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
    const isStaff = isAdmin || role === 'DOCTOR' || role === 'PRATICIEN' || role === 'SECRETARY' || role === 'SECRETAIRE';
    const callerUid = req.user?.uuid || req.user?.id;
    const requestedSpace = req.query.space || req.body?.space;
    if ((!requestedSpace || requestedSpace === 'all') && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Seul un administrateur peut effacer toutes les notifications.' });
    }
    const space = isAdmin ? requestedSpace : (isStaff ? 'doctor' : 'patient');
    const doctorId = isAdmin ? (req.query.doctorId || req.body?.doctorId) : (isStaff ? (req.user?.doctorId || null) : null);
    const doctorName = isAdmin ? (req.query.doctorName || req.body?.doctorName) : (isStaff ? (req.user?.name || '') : '');
    const patientId = isAdmin ? (req.query.patientId || req.body?.patientId || callerUid) : callerUid;
    const activeDocName = (doctorName || '').toLowerCase().replace(/^(dr\.?|docteur)\s*/i, '').trim();

    if (!space || space === 'all') {
      db.data.notifications = [];
    } else if (space === 'doctor' && (doctorId || activeDocName)) {
      // Clear ONLY this specific doctor's notifications, leaving other doctors completely untouched!
      db.data.notifications = (db.data.notifications || []).filter(n => {
        if (n.space !== 'doctor') return true; // Keep other spaces
        if (doctorId && n.doctorId === doctorId) return false; // Remove matching doctorId
        if (activeDocName && n.doctorName) {
          const nDoc = n.doctorName.toLowerCase().replace(/^(dr\.?|docteur)\s*/i, '').trim();
          if (nDoc.includes(activeDocName) || activeDocName.includes(nDoc)) return false; // Remove matching doctorName
        }
        if (!doctorId && !activeDocName) return false;
        return true; // Keep all other doctors' notifications intact!
      });
    } else if (space === 'patient' && patientId) {
      // Clear ONLY this specific patient's notifications:
      // 1. Delete personal notifications for this patient
      db.data.notifications = (db.data.notifications || []).filter(n => {
        if (n.patientId && n.patientId === patientId) return false;
        if (n.userId && n.userId === patientId) return false;
        return true;
      });
      // 2. Mark notifsClearedAt on the patient user record so prior broadcast alerts are filtered out
      const user = (db.data.users || []).find(u => u.uuid === patientId || u.id === patientId);
      if (user) {
        user.notifsClearedAt = new Date().toISOString();
      }
    } else if (space === 'admin') {
      // Clear ONLY admin new-doctor notifications, leaving doctor/patient notifications untouched
      db.data.notifications = (db.data.notifications || []).filter(n => !isNewDoctorAdminNotif(n));
    } else {
      db.data.notifications = (db.data.notifications || []).filter(n => n.space !== space && n.space !== 'all');
    }
    db.save();

    const io = req.app.get('io');
    if (io) {
      io.emit('notif:update', { action: 'clear', space: space || 'all', doctorId, doctorName, patientId });
      io.emit('notif:sync', { action: 'clear', space: space || 'all', doctorId, doctorName, patientId });
    }

    res.json({ success: true, message: 'Notifications effacées avec succès.' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erreur: ' + err.message });
  }
});

module.exports = {
  router,
  broadcastNotification
};
