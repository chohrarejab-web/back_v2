const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../config/database');
const { verifyToken, requireRole } = require('../middleware/auth');

const router = express.Router();

const DEFAULT_SECRETARY_PERMISSIONS = {
  agenda: true,
  retard: true,
  caisse: true,
  whatsapp: true,
  cabinet: false
};

function sanitizePermissions(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  return {
    agenda: true, // Always allowed for front-desk operations
    retard: src.retard !== undefined ? Boolean(src.retard) : true,
    caisse: src.caisse !== undefined ? Boolean(src.caisse) : true,
    whatsapp: src.whatsapp !== undefined ? Boolean(src.whatsapp) : true,
    cabinet: src.cabinet !== undefined ? Boolean(src.cabinet) : false
  };
}

function resolveDoctorScope(req) {
  const role = String(req.user?.role || '').toUpperCase();
  const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
  const queryDocId = req.query?.doctorId || req.body?.doctorId || null;
  if (isAdmin) return queryDocId || req.user?.doctorId || null;
  return req.user?.doctorId || req.user?.doctor_id || null;
}

function toSafeSecretary(u) {
  return {
    uuid: u.uuid,
    id: u.uuid,
    name: u.name || 'Secrétaire',
    email: u.email,
    phone: u.phone || '',
    role: 'SECRETAIRE',
    doctorId: u.doctorId || u.doctor_id || null,
    accountStatus: String(u.accountStatus || u.account_status || 'ACTIVE').toUpperCase(),
    secretaryPermissions: sanitizePermissions(u.secretaryPermissions || u.secretary_permissions),
    createdAt: u.createdAt || u.created_at || null
  };
}

// GET /api/secretary - List secretaries belonging strictly to the authenticated doctor's cabinet
router.get(
  '/',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant médecin introuvable.' });
      }
      const list = db.filter('users', (u) => {
        const r = String(u.role || '').toUpperCase();
        const uDocId = u.doctorId || u.doctor_id;
        return (r === 'SECRETAIRE' || r === 'SECRETARY') && String(uDocId) === String(doctorId);
      });
      res.json({
        success: true,
        count: list.length,
        data: list.map(toSafeSecretary)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// POST /api/secretary - Doctor creates a dedicated secretary account for their cabinet
router.post(
  '/',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      if (!doctorId) {
        return res.status(400).json({ success: false, message: 'Identifiant médecin introuvable.' });
      }

      const name = String(req.body?.name || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const phone = String(req.body?.phone || '').trim();
      const password = String(req.body?.password || '');

      if (name.length < 2) {
        return res.status(400).json({ success: false, message: 'Le nom complet de la secrétaire est obligatoire.' });
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: 'Adresse email invalide.' });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, message: 'Le mot de passe doit contenir au moins 6 caractères.' });
      }

      const existing = db.findOne('users', (u) => String(u.email || '').toLowerCase() === email);
      if (existing) {
        return res.status(409).json({ success: false, message: 'Cet email est déjà utilisé par un autre compte Maw3idi.' });
      }

      const existingCount = db.filter('users', (u) => {
        const r = String(u.role || '').toUpperCase();
        return (r === 'SECRETAIRE' || r === 'SECRETARY') && String(u.doctorId || u.doctor_id) === String(doctorId);
      }).length;
      if (existingCount >= 3) {
        return res.status(400).json({ success: false, message: 'Limite atteinte : vous pouvez créer jusqu\'à 3 comptes secrétariat par cabinet.' });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const permissions = sanitizePermissions(req.body?.permissions || DEFAULT_SECRETARY_PERMISSIONS);
      const newSec = {
        uuid: `usr-sec-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        email,
        passwordHash,
        name,
        phone,
        role: 'SECRETAIRE',
        doctorId,
        accountStatus: 'ACTIVE',
        secretaryPermissions: permissions,
        createdAt: new Date().toISOString()
      };

      db.insert('users', newSec);
      return res.status(201).json({
        success: true,
        message: `Compte secrétariat créé avec succès pour ${name}.`,
        data: toSafeSecretary(newSec)
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur création secrétaire: ' + err.message });
    }
  }
);

// PATCH /api/secretary/:uuid - Update secretary permissions, status (ACTIVE/SUSPENDED), info, or password
router.patch(
  '/:uuid',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const targetUuid = req.params.uuid;
      const existing = db.findOne('users', (u) => u.uuid === targetUuid || u.id === targetUuid);

      if (!existing) {
        return res.status(404).json({ success: false, message: 'Compte secrétariat introuvable.' });
      }

      const role = String(req.user?.role || '').toUpperCase();
      const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
      if (!isAdmin && String(existing.doctorId || existing.doctor_id) !== String(doctorId)) {
        return res.status(403).json({ success: false, message: 'Accès refusé : ce compte n\'appartient pas à votre cabinet.' });
      }

      const updates = {};
      if (req.body?.name && String(req.body.name).trim().length >= 2) {
        updates.name = String(req.body.name).trim();
      }
      if (req.body?.phone !== undefined) {
        updates.phone = String(req.body.phone || '').trim();
      }
      if (req.body?.permissions && typeof req.body.permissions === 'object') {
        updates.secretaryPermissions = sanitizePermissions(req.body.permissions);
      }
      if (req.body?.accountStatus) {
        const st = String(req.body.accountStatus).toUpperCase();
        if (st === 'ACTIVE' || st === 'SUSPENDED') {
          updates.accountStatus = st;
        }
      }
      if (req.body?.password) {
        const pwd = String(req.body.password);
        if (pwd.length < 6) {
          return res.status(400).json({ success: false, message: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
        }
        updates.passwordHash = await bcrypt.hash(pwd, 10);
      }

      db.update('users', (u) => u.uuid === existing.uuid, updates);
      const updated = db.findOne('users', (u) => u.uuid === existing.uuid);
      const safeUpdated = toSafeSecretary(updated);

      // Push real-time permission/status update to the secretary's live session (no page refresh needed)
      const io = req.app.get('io');
      if (io && safeUpdated) {
        const payload = {
          doctorId: safeUpdated.doctorId || doctorId,
          secretaryUuid: safeUpdated.uuid,
          secretaryEmail: safeUpdated.email,
          name: safeUpdated.name,
          accountStatus: safeUpdated.accountStatus,
          permissions: safeUpdated.permissions,
          updatedAt: new Date().toISOString()
        };
        if (payload.doctorId) {
          io.to(`doctor:${payload.doctorId}`).emit('secretary:updated', payload);
        }
        io.emit('secretary:updated', payload);
      }

      res.json({
        success: true,
        message: 'Compte secrétariat mis à jour avec succès.',
        data: safeUpdated
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur mise à jour secrétaire: ' + err.message });
    }
  }
);

// DELETE /api/secretary/:uuid - Permanently delete secretary account
router.delete(
  '/:uuid',
  verifyToken,
  requireRole('DOCTOR', 'PRATICIEN', 'ADMIN', 'SUPER_ADMIN'),
  (req, res) => {
    try {
      const doctorId = resolveDoctorScope(req);
      const targetUuid = req.params.uuid;
      const existing = db.findOne('users', (u) => u.uuid === targetUuid || u.id === targetUuid);

      if (!existing) {
        return res.status(404).json({ success: false, message: 'Compte secrétariat introuvable.' });
      }

      const role = String(req.user?.role || '').toUpperCase();
      const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
      if (!isAdmin && String(existing.doctorId || existing.doctor_id) !== String(doctorId)) {
        return res.status(403).json({ success: false, message: 'Accès refusé : ce compte n\'appartient pas à votre cabinet.' });
      }

      db.remove('users', (u) => u.uuid === existing.uuid);

      // Immediately revoke the secretary's active browser session if logged in
      const io = req.app.get('io');
      if (io) {
        const targetDoctorId = existing.doctorId || existing.doctor_id || doctorId;
        const payload = {
          doctorId: targetDoctorId,
          secretaryUuid: existing.uuid,
          secretaryEmail: existing.email,
          deletedAt: new Date().toISOString()
        };
        if (targetDoctorId) {
          io.to(`doctor:${targetDoctorId}`).emit('secretary:deleted', payload);
        }
        io.emit('secretary:deleted', payload);
      }

      res.json({
        success: true,
        message: `Compte secrétariat de ${existing.name} supprimé définitivement.`
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Erreur suppression secrétaire: ' + err.message });
    }
  }
);

module.exports = router;
