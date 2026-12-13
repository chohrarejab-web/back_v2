-- ============================================================================
-- SahaTN / Maw2idi — MySQL / MariaDB Relational Schema
-- Conforme aux spécifications INPDP (Loi N° 2004-63) et architecture e-Santé Tunisie
-- Compatible with MySQL 8.0+ and MariaDB 10.4+ (InnoDB / utf8mb4)
-- Note: Tenant/patient/doctor isolation is enforced at the Express API
--       authorization middleware & route ownership layer.
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
    uuid VARCHAR(64) PRIMARY KEY,
    email VARCHAR(191) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    role VARCHAR(32) DEFAULT 'PATIENT',
    doctor_id VARCHAR(64),
    phone VARCHAR(64),
    avatar LONGTEXT,
    cv_file_name VARCHAR(255),
    cv_file_data LONGTEXT,
    signature LONGTEXT,
    signature_data LONGTEXT,
    stamp LONGTEXT,
    stamp_data LONGTEXT,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_users_role (role),
    INDEX idx_users_doctor_id (doctor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS doctors (
    id VARCHAR(64) PRIMARY KEY,
    uuid VARCHAR(64),
    name VARCHAR(255) NOT NULL,
    title VARCHAR(64) DEFAULT 'Dr.',
    specialty VARCHAR(255),
    specialty_fr VARCHAR(255),
    specialty_ar VARCHAR(255),
    specialty_id VARCHAR(64),
    city VARCHAR(128),
    delegation VARCHAR(128),
    address LONGTEXT,
    phone VARCHAR(64),
    email VARCHAR(191),
    fee VARCHAR(64) DEFAULT '70 TND',
    cnam TINYINT(1) DEFAULT 1,
    cnam_reimbursement VARCHAR(64),
    cnam_type VARCHAR(64),
    cnam_code VARCHAR(64),
    insurance_accepted TINYINT(1) DEFAULT 1,
    telehealth TINYINT(1) DEFAULT 0,
    rating DECIMAL(3,2) DEFAULT 5.00,
    reviews_count INT DEFAULT 0,
    review_count INT DEFAULT 0,
    avatar LONGTEXT,
    cv_file_name VARCHAR(255),
    cv_file_data LONGTEXT,
    signature LONGTEXT,
    signature_data LONGTEXT,
    stamp LONGTEXT,
    stamp_data LONGTEXT,
    active TINYINT(1) DEFAULT 1,
    account_finalized TINYINT(1) DEFAULT 1,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_doctors_city (city),
    INDEX idx_doctors_specialty_id (specialty_id),
    INDEX idx_doctors_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS appointments (
    id VARCHAR(64) PRIMARY KEY,
    patient_id VARCHAR(64),
    patient_name VARCHAR(255),
    patient_phone VARCHAR(64),
    doctor_id VARCHAR(64),
    doctor_name VARCHAR(255),
    specialty VARCHAR(255),
    date VARCHAR(32),
    date_iso VARCHAR(32),
    time VARCHAR(32),
    type VARCHAR(32) DEFAULT 'PRESENTIEL',
    fee VARCHAR(64) DEFAULT '70 TND',
    ticket_number VARCHAR(64),
    status VARCHAR(32) DEFAULT 'CONFIRMED',
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_appointments_patient (patient_id),
    INDEX idx_appointments_doctor (doctor_id),
    INDEX idx_appointments_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS queue (
    id VARCHAR(64) PRIMARY KEY,
    doctor_id VARCHAR(64),
    ticket_number VARCHAR(64),
    patient_name VARCHAR(255),
    status VARCHAR(32) DEFAULT 'WAITING',
    position INT DEFAULT 1,
    estimated_wait_minutes INT DEFAULT 15,
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_queue_doctor (doctor_id),
    INDEX idx_queue_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS patient_health_records (
    id VARCHAR(64) PRIMARY KEY,
    patient_id VARCHAR(64) UNIQUE,
    blood_type VARCHAR(16),
    allergies LONGTEXT,
    chronic_conditions LONGTEXT,
    emergency_contact JSON,
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS medical_documents (
    id VARCHAR(64) PRIMARY KEY,
    patient_id VARCHAR(64),
    doctor_id VARCHAR(64),
    title VARCHAR(255),
    document_type VARCHAR(64),
    file_url LONGTEXT,
    file_name VARCHAR(255),
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_medical_documents_patient (patient_id),
    INDEX idx_medical_documents_doctor (doctor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dependents (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64),
    name VARCHAR(255),
    relationship VARCHAR(64),
    date_of_birth VARCHAR(32),
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_dependents_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS prescriptions (
    id VARCHAR(64) PRIMARY KEY,
    appointment_id VARCHAR(64),
    patient_id VARCHAR(64),
    doctor_id VARCHAR(64),
    medications JSON,
    notes LONGTEXT,
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_prescriptions_patient (patient_id),
    INDEX idx_prescriptions_doctor (doctor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS reviews (
    id VARCHAR(64) PRIMARY KEY,
    doctor_id VARCHAR(64),
    patient_id VARCHAR(64),
    patient_name VARCHAR(255),
    rating DECIMAL(3,2) DEFAULT 5.00,
    comment LONGTEXT,
    status VARCHAR(32) DEFAULT 'PUBLIÉ',
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_reviews_doctor (doctor_id),
    INDEX idx_reviews_patient (patient_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS praticien_requests (
    id VARCHAR(64) PRIMARY KEY,
    uuid VARCHAR(64),
    name VARCHAR(255),
    firstname VARCHAR(255),
    lastname VARCHAR(255),
    email VARCHAR(191),
    phone VARCHAR(64),
    postal VARCHAR(32),
    objet LONGTEXT,
    spec VARCHAR(255),
    specialty_id VARCHAR(64),
    city VARCHAR(128),
    delegation VARCHAR(128),
    address LONGTEXT,
    ordre VARCHAR(64),
    cnam TINYINT(1) DEFAULT 1,
    cv_file_name VARCHAR(255),
    cv_file_data LONGTEXT,
    signature LONGTEXT,
    signature_data LONGTEXT,
    stamp LONGTEXT,
    stamp_data LONGTEXT,
    avatar LONGTEXT,
    fee VARCHAR(64) DEFAULT '70 TND',
    date VARCHAR(32),
    status VARCHAR(32) DEFAULT 'PENDING',
    doctor_id VARCHAR(64),
    account_finalized TINYINT(1) DEFAULT 0,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_praticien_requests_status (status),
    INDEX idx_praticien_requests_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
    id VARCHAR(64) PRIMARY KEY,
    timestamp DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    tunis_time VARCHAR(64),
    prev_hash VARCHAR(128),
    hash VARCHAR(128),
    action VARCHAR(255),
    actor JSON,
    resource VARCHAR(255),
    client_ip VARCHAR(64),
    status VARCHAR(64),
    details LONGTEXT,
    compliance VARCHAR(128) DEFAULT 'INPDP_TUNISIE_2004_63',
    INDEX idx_audit_logs_timestamp (timestamp),
    INDEX idx_audit_logs_action (action)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS revoked_tokens (
    id VARCHAR(64) PRIMARY KEY,
    token LONGTEXT,
    expires_at DATETIME(3),
    revoked_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS claims (
    id VARCHAR(64) PRIMARY KEY,
    patient_id VARCHAR(64),
    doctor_id VARCHAR(64),
    appointment_id VARCHAR(64),
    amount VARCHAR(64),
    cnam_code VARCHAR(64),
    status VARCHAR(32) DEFAULT 'PENDING',
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_claims_patient (patient_id),
    INDEX idx_claims_doctor (doctor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS doctor_subscriptions (
    id VARCHAR(64) PRIMARY KEY,
    doctor_id VARCHAR(64) UNIQUE NOT NULL,
    plan_id VARCHAR(64) NOT NULL,
    plan_name VARCHAR(128),
    billing_cycle VARCHAR(16) DEFAULT 'monthly',
    status VARCHAR(32) DEFAULT 'pending',
    starts_at DATETIME(3),
    expires_at DATETIME(3),
    last_payment_id VARCHAR(64),
    updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_doctor_subscriptions_doctor (doctor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS offline_payments (
    id VARCHAR(64) PRIMARY KEY,
    reference_code VARCHAR(64) UNIQUE NOT NULL,
    doctor_id VARCHAR(64) NOT NULL,
    doctor_name VARCHAR(255),
    doctor_email VARCHAR(191),
    plan_id VARCHAR(64) NOT NULL,
    plan_name VARCHAR(128),
    billing_cycle VARCHAR(16) DEFAULT 'monthly',
    amount_tnd DECIMAL(10,2) NOT NULL,
    method VARCHAR(32) NOT NULL,
    transaction_ref VARCHAR(128),
    receipt_url LONGTEXT,
    notes LONGTEXT,
    status VARCHAR(32) DEFAULT 'pending',
    reviewed_by VARCHAR(128),
    reviewed_at DATETIME(3),
    rejection_reason LONGTEXT,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_offline_payments_doctor (doctor_id),
    INDEX idx_offline_payments_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
    id VARCHAR(64) PRIMARY KEY,
    space VARCHAR(32) DEFAULT 'admin',
    category VARCHAR(64),
    title VARCHAR(255),
    message LONGTEXT,
    `read` TINYINT(1) DEFAULT 0,
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_notifications_space (space),
    INDEX idx_notifications_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS doctor_schedules (
    doctor_id VARCHAR(64) PRIMARY KEY,
    schedule JSON NOT NULL,
    updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS referral_letters (
    id VARCHAR(64) PRIMARY KEY,
    from_doctor_id VARCHAR(64),
    to_doctor_id VARCHAR(64),
    patient_id VARCHAR(64),
    patient_name VARCHAR(255),
    status VARCHAR(32) DEFAULT 'UNREAD',
    payload JSON,
    created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_referral_letters_from (from_doctor_id),
    INDEX idx_referral_letters_to (to_doctor_id),
    INDEX idx_referral_letters_patient (patient_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS device_tokens (
    fcm_token VARCHAR(255) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL,
    role VARCHAR(32) DEFAULT 'PATIENT',
    doctor_id VARCHAR(64),
    lang VARCHAR(16) DEFAULT 'fr',
    platform VARCHAR(32) DEFAULT 'android',
    updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
    INDEX idx_device_tokens_user (user_id),
    INDEX idx_device_tokens_doctor (doctor_id)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


CREATE TABLE IF NOT EXISTS campaigns (
    id VARCHAR(120) PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    message LONGTEXT NOT NULL,
    channels_json LONGTEXT,
    target_role VARCHAR(50) DEFAULT 'patients',
    target_governorate VARCHAR(100) DEFAULT 'all',
    target_doctor_id VARCHAR(120) DEFAULT 'all',
    trigger_state VARCHAR(50) DEFAULT 'active',
    action_url VARCHAR(255) DEFAULT '/patient/dashboard',
    status VARCHAR(40) DEFAULT 'QUEUED',
    audience_count INT DEFAULT 0,
    sent_count INT DEFAULT 0,
    delivered_count INT DEFAULT 0,
    opened_count INT DEFAULT 0,
    clicked_count INT DEFAULT 0,
    failed_count INT DEFAULT 0,
    scheduled_at VARCHAR(100),
    started_at VARCHAR(100),
    completed_at VARCHAR(100),
    created_by VARCHAR(120),
    created_at VARCHAR(100)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
