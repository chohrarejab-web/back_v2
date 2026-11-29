const jwt = require('jsonwebtoken');
const { maskName } = require('../middleware/security.middleware');
const { JWT_SECRET, isTokenRevoked } = require('../middleware/auth');

function parseCookieHeader(cookieHeader) {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach(cookie => {
    let [name, ...rest] = cookie.split('=');
    name = name?.trim();
    if (!name) return;
    list[name] = decodeURIComponent(rest.join('=').trim());
  });
  return list;
}

function autoArchivePastQueue(db) {
  try {
    const d = new Date();
    const todayIso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const rawQueue = db.get('queue') || [];
    let modified = false;

    rawQueue.forEach(item => {
      let itemDate = item.dateIso || (item.createdAt ? String(item.createdAt).slice(0, 10) : null);
      if (!itemDate && item.uuid) {
        try {
          const ts = parseInt(String(item.uuid).replace(/\D/g, ''), 10);
          if (ts > 1000000000000 && ts < 2500000000000) {
            const dateObj = new Date(ts);
            if (!isNaN(dateObj.getTime())) itemDate = dateObj.toISOString().slice(0, 10);
          }
        } catch (e) {}
      }
      if (!item.dateIso && itemDate) {
        item.dateIso = itemDate;
        modified = true;
      }
      if (itemDate && itemDate < todayIso && (item.stage === 'SALLE_D_ATTENTE' || item.stage === 'ARRIVE' || item.stage === 'EN_CONSULTATION')) {
        item.stage = 'TERMINE';
        modified = true;
      }
    });

    if (modified) {
      db.set('queue', rawQueue);
    }
  } catch (err) {
    console.warn('autoArchivePastQueue error:', err);
  }
}

function isAdminUser(user) {
  const r = String(user?.role || '').toUpperCase();
  return r === 'ADMIN' || r === 'SUPER_ADMIN';
}

function isStaffForDoctor(user, doctorId) {
  if (!user || !doctorId) return false;
  if (isAdminUser(user)) return true;
  const r = String(user.role || '').toUpperCase();
  const isStaff = r === 'DOCTOR' || r === 'PRATICIEN' || r === 'SECRETARY' || r === 'SECRETAIRE';
  if (!isStaff) return false;
  return Boolean(user.doctorId && String(user.doctorId) === String(doctorId));
}

// Real-Time WebSocket Controller for Live Waiting Room (JWT-authenticated rooms)
function initQueueSocket(io, db) {
  // Attach verified user identity from JWT when provided (public visitors remain unauthenticated with socket.user = null)
  io.use((socket, next) => {
    try {
      let token = socket.handshake.auth?.token || null;
      if (!token && socket.handshake.headers?.authorization) {
        const hdr = socket.handshake.headers.authorization;
        token = hdr.startsWith('Bearer ') ? hdr.slice(7) : hdr;
      }
      if (!token && socket.handshake.headers?.cookie) {
        const cookies = parseCookieHeader(socket.handshake.headers.cookie);
        token = cookies['sahatn_admin_token'] || cookies['sahatn_auth_token'] || null;
      }
      if (token && !isTokenRevoked(token)) {
        socket.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } else {
        socket.user = null;
      }
    } catch {
      socket.user = null;
    }
    next();
  });

  io.on('connection', (socket) => {
    autoArchivePastQueue(db);

    const user = socket.user;
    const maskQueue = (list) => list.map(item => ({ ...item, patientName: maskName(item.patientName) }));

    // Support room joining via handshake query — strictly authorized
    const qDoctorId = socket.handshake.query?.doctorId;
    const qPatientId = socket.handshake.query?.patientId;
    if (qDoctorId && isStaffForDoctor(user, qDoctorId)) {
      socket.join(`doctor:${qDoctorId}`);
      socket.join(`cabinet:${qDoctorId}`);
    }
    if (qPatientId && user && (isAdminUser(user) || String(user.uuid || user.id) === String(qPatientId))) {
      socket.join(`patient:${qPatientId}`);
    }

    // Join doctor-specific room & cabinet room (strictly authorized; guests receive masked public queue only)
    const handleJoinDoctorRoom = (doctorId) => {
      if (!doctorId) return;
      const authorized = isStaffForDoctor(socket.user, doctorId);
      const doctorQueue = (db.get('queue') || []).filter(item => item.doctorId === doctorId);

      if (!authorized) {
        socket.join(`public:doctor:${doctorId}`);
        socket.emit('queue:init', {
          queue: maskQueue(doctorQueue),
          delayMinutes: db.data?.delayMinutes || 0
        });
        return;
      }

      const cabRoom = `cabinet:${doctorId}`;
      const docRoom = `doctor:${doctorId}`;
      if (!socket.rooms.has(cabRoom)) socket.join(cabRoom);
      if (!socket.rooms.has(docRoom)) socket.join(docRoom);
      socket.emit('queue:init', {
        queue: doctorQueue,
        delayMinutes: db.data?.delayMinutes || 0
      });
    };

    socket.on('join:cabinet', handleJoinDoctorRoom);
    socket.on('join:doctor', handleJoinDoctorRoom);

    socket.on('join:patient', (patientId) => {
      if (!patientId || !socket.user) return;
      if (!isAdminUser(socket.user) && String(socket.user.uuid || socket.user.id) !== String(patientId)) {
        return; // Block cross-patient eavesdropping
      }
      const patRoom = `patient:${patientId}`;
      if (!socket.rooms.has(patRoom)) socket.join(patRoom);
    });

    socket.on('join:admin', () => {
      if (!isAdminUser(socket.user)) return; // Block non-admin room access
      if (!socket.rooms.has('admin')) socket.join('admin');
    });

    // Real-Time SMS & WhatsApp Communication Handlers (authenticated staff only; scoped rooms, no global broadcast)
    socket.on('communication:send', (data) => {
      if (!data || !socket.user) return;
      const targetDocId = isAdminUser(socket.user) ? (data.doctorId || 'doc-1') : socket.user.doctorId;
      if (!targetDocId || !isStaffForDoctor(socket.user, targetDocId)) return;
      io.to(`doctor:${targetDocId}`).to(`cabinet:${targetDocId}`).to('admin').emit('communication:sent', data);
      if (data.patientId) {
        io.to(`patient:${data.patientId}`).emit('communication:received', data);
      }
    });

    socket.on('communication:reply', (data) => {
      if (!data || !socket.user) return;
      const targetDocId = isAdminUser(socket.user) ? (data.doctorId || 'doc-1') : socket.user.doctorId;
      if (!targetDocId || !isStaffForDoctor(socket.user, targetDocId)) return;
      io.to(`doctor:${targetDocId}`).to(`cabinet:${targetDocId}`).to('admin').emit('communication:reply', data);
    });

    socket.on('communication:typing', (data) => {
      if (!data || !socket.user) return;
      const targetDocId = isAdminUser(socket.user) ? (data.doctorId || 'doc-1') : socket.user.doctorId;
      if (!targetDocId || !isStaffForDoctor(socket.user, targetDocId)) return;
      io.to(`doctor:${targetDocId}`).emit('communication:typing', data);
    });

    // Initial queue state: unmasked ONLY for authorized staff of that doctor
    const allQueue = db.get('queue') || [];
    if (qDoctorId && isStaffForDoctor(user, qDoctorId)) {
      socket.emit('queue:init', {
        queue: allQueue.filter(item => item.doctorId === qDoctorId),
        delayMinutes: db.data?.delayMinutes || 0
      });
    } else {
      socket.emit('queue:init', {
        queue: maskQueue(qDoctorId ? allQueue.filter(item => item.doctorId === qDoctorId) : allQueue),
        delayMinutes: db.data?.delayMinutes || 0
      });
    }
  });
}

module.exports = initQueueSocket;
