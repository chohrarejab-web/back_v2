/**
 * Canonical Appointment / Cabinet Queue Statuses (Single Source of Truth on `appointments`)
 *
 * 4 Main Cabinet States:
 *   - NOT_ON_CABINET : Booked / confirmed, patient has not arrived at the clinic yet
 *   - EN_ATTENTE     : Patient checked in at reception (Salle d'Attente)
 *   - EN_BUREAU      : Patient called into the doctor's office (En Consultation)
 *   - TERMINE        : Consultation finished
 *
 * Archived Cancellation State (Option A):
 *   - ANNULE         : Cancelled appointment (preserved for history, excluded from active queue)
 */

const APPOINTMENT_STATUS = {
  NOT_ON_CABINET: 'NOT_ON_CABINET',
  EN_ATTENTE: 'EN_ATTENTE',
  EN_BUREAU: 'EN_BUREAU',
  TERMINE: 'TERMINE',
  ANNULE: 'ANNULE'
};

const VALID_STATUSES = new Set(Object.values(APPOINTMENT_STATUS));

function normalizeAppointmentStatus(raw, fallback = APPOINTMENT_STATUS.NOT_ON_CABINET) {
  if (!raw) return fallback;
  const s = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');

  if (VALID_STATUSES.has(s)) return s;

  if (['NOT_ON_CABINE', 'NON_ARRIVE', 'CONFIRMED', 'CONFIRME', 'PENDING', 'SCHEDULED', 'BOOKED', 'A_VENIR'].includes(s)) {
    return APPOINTMENT_STATUS.NOT_ON_CABINET;
  }
  if (['ON_ATTENDE', 'ON_ATTENTE', 'WAITING', 'SALLE_D_ATTENTE', 'ARRIVE', 'ARRIVED', 'CHECKED_IN'].includes(s)) {
    return APPOINTMENT_STATUS.EN_ATTENTE;
  }
  if (['ON_BUREAU', 'IN_BUREAU', 'IN_CONSULTATION', 'EN_CONSULTATION', 'IN_PROGRESS', 'CALLED'].includes(s)) {
    return APPOINTMENT_STATUS.EN_BUREAU;
  }
  if (['COMPLETED', 'DONE', 'FINISHED', 'CLOTURE'].includes(s)) {
    return APPOINTMENT_STATUS.TERMINE;
  }
  if (['CANCELLED', 'CANCELED', 'ABSENT', 'NO_SHOW'].includes(s)) {
    return APPOINTMENT_STATUS.ANNULE;
  }
  return fallback;
}

function statusToLegacyStage(status) {
  const canonical = normalizeAppointmentStatus(status);
  switch (canonical) {
    case APPOINTMENT_STATUS.EN_ATTENTE:
      return 'SALLE_D_ATTENTE';
    case APPOINTMENT_STATUS.EN_BUREAU:
      return 'EN_CONSULTATION';
    case APPOINTMENT_STATUS.TERMINE:
      return 'TERMINE';
    case APPOINTMENT_STATUS.ANNULE:
      return 'ANNULE';
    default:
      return 'NON_ARRIVE';
  }
}

function toQueueProjection(apt) {
  if (!apt) return null;
  const canonicalStatus = normalizeAppointmentStatus(apt.status || apt.stage);
  const stage = statusToLegacyStage(canonicalStatus);
  return {
    ...apt,
    id: apt.id,
    uuid: apt.id,
    appointmentId: apt.id,
    doctorId: apt.doctorId || apt.doctor_id,
    patient: apt.patientName || apt.patient_name || apt.patient || 'Patient',
    patientName: apt.patientName || apt.patient_name || apt.patient || 'Patient',
    patientPhone: apt.patientPhone || apt.patient_phone || apt.phone || '',
    phone: apt.patientPhone || apt.patient_phone || apt.phone || '',
    ticket: apt.ticketNumber || apt.ticket_number || apt.ticket || null,
    ticketNumber: apt.ticketNumber || apt.ticket_number || apt.ticket || null,
    rank: apt.queuePosition ?? apt.queue_position ?? apt.rank ?? null,
    queuePosition: apt.queuePosition ?? apt.queue_position ?? apt.rank ?? null,
    status: canonicalStatus,
    stage,
    checkedInAt: apt.checkedInAt || apt.checked_in_at || null,
    calledAt: apt.calledAt || apt.called_at || null,
    completedAt: apt.completedAt || apt.completed_at || null
  };
}

module.exports = {
  APPOINTMENT_STATUS,
  VALID_STATUSES,
  normalizeAppointmentStatus,
  statusToLegacyStage,
  toQueueProjection
};
