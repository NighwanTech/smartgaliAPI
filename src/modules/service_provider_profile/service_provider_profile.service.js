import path from 'path';
import fs from 'fs';
import env from '../../config/env.js';
import sequelize from '../../config/db.js';
import { Op } from 'sequelize';
import ServiceProviderProfile from './service_provider_profile.model.js';
import ProviderDocument from './provider_document.model.js';
import User from '../user/user.model.js';
import UserProfile from '../userProfile/userProfile.model.js';
import UserAddress from '../profile/user_address.model.js';
import businessCoverageService from '../business_profile/business_coverage.service.js';
import ServiceCategory from '../service_category/service_category.model.js';
import KycDocumentType from '../service_category/kyc_document_type.model.js';
import CategoryDocumentRequirement from '../service_category/category_document_requirement.model.js';
import ServiceListing from '../service_listing/service_listing.model.js';
import ServiceBooking from '../service_booking/service_booking.model.js';
import ServiceBookingTimeline from '../service_booking/service_booking_timeline.model.js';
import { getLiveBookingGovernance } from '../service_config/service_booking_governance.service.js';
import { emitNotification } from '../notification/notification.service.js';
import { audit } from '../audit_log/audit_log.service.js';
import { getImageUrl } from '../../utils/fileUpload.js';
import { logger } from '../../utils/logger.js';

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const PROVIDER_PROFILE_KYC_COLUMNS = [
  ['pan_number', 'VARCHAR(20) NULL'],
  ['gstin', 'VARCHAR(20) NULL'],
  ['gst_exempt', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['legal_entity_type', "VARCHAR(50) NOT NULL DEFAULT 'individual'"],
  ['gov_id_type', 'VARCHAR(50) NULL'],
  ['gov_id_number', 'VARCHAR(100) NULL'],
  ['bank_account_name', 'VARCHAR(150) NULL'],
  ['bank_name', 'VARCHAR(150) NULL'],
  ['bank_account_number', 'VARCHAR(40) NULL'],
  ['bank_ifsc', 'VARCHAR(20) NULL'],
  ['upi_id', 'VARCHAR(100) NULL'],
  ['rejection_reason', 'TEXT NULL'],
  ['submitted_at', 'DATETIME NULL'],
  ['reviewed_by', 'BIGINT NULL'],
  ['reviewed_at', 'DATETIME NULL'],
  ['terms_accepted', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['terms_accepted_at', 'DATETIME NULL'],
];

const PROVIDER_DOCUMENT_KYC_COLUMNS = [
  ['doc_code', 'VARCHAR(60) NULL'],
  ['layer', "VARCHAR(20) NOT NULL DEFAULT 'category'"],
  ['file_name', 'VARCHAR(255) NULL'],
  ['mime_type', 'VARCHAR(100) NULL'],
  ['admin_remark', 'TEXT NULL'],
  ['rule_id', 'BIGINT NULL'],
];

const PROVIDER_COMMON_KYC_RULES = Object.freeze([
  {
    doc_code: 'PROVIDER_GOV_ID',
    code: 'identity_proof',
    title: 'Owner Aadhaar / Govt ID Proof',
    layer: 'common',
    is_mandatory: true,
    requires_expiry: false,
    needs_number: true,
    number_label: 'Govt ID / Aadhaar Number',
    number_placeholder: 'XXXX-XXXX-XXXX',
    number_regex: null,
    help_text: 'Upload clear scan of Aadhaar Card, Driving License, or Passport.',
    requires_file: true,
    display_order: 1,
  },
  {
    doc_code: 'PROVIDER_PAN',
    code: 'identity_proof',
    title: 'Owner PAN Card',
    layer: 'common',
    is_mandatory: true,
    requires_expiry: false,
    needs_number: true,
    number_label: 'PAN Card Number',
    number_placeholder: 'ABCDE1234F',
    number_regex: '^[A-Z]{5}[0-9]{4}[A-Z]{1}$',
    help_text: '10-character PAN Card issued by Income Tax Dept.',
    requires_file: true,
    display_order: 2,
  },
  {
    doc_code: 'PROVIDER_ADDRESS',
    code: 'address_proof',
    title: 'Address / Utility Proof',
    layer: 'common',
    is_mandatory: false,
    requires_expiry: false,
    needs_number: false,
    number_label: null,
    number_placeholder: null,
    number_regex: null,
    help_text: 'Electricity bill, Rent agreement, or Municipal utility bill.',
    requires_file: true,
    display_order: 3,
  },
  {
    doc_code: 'PROVIDER_BANK_PROOF',
    code: 'other',
    title: 'Cancelled Cheque / Bank Passbook',
    layer: 'common',
    is_mandatory: false,
    requires_expiry: false,
    needs_number: true,
    number_label: 'Bank Account / Cheque Ref',
    number_placeholder: 'Account / Cheque Number',
    number_regex: null,
    help_text: 'Proof matching payout bank account holder name.',
    requires_file: true,
    display_order: 4,
  },
]);

let providerKycSchemaPromise = null;

export const ensureProviderKycSchemaReady = async () => {
  if (!providerKycSchemaPromise) {
    providerKycSchemaPromise = (async () => {
      try {
        const [profileCols] = await sequelize.query('SHOW COLUMNS FROM service_provider_profiles');
        const profileSet = new Set(profileCols.map((c) => String(c.Field).toLowerCase()));
        for (const [colName, colDef] of PROVIDER_PROFILE_KYC_COLUMNS) {
          if (!profileSet.has(colName.toLowerCase())) {
            await sequelize.query(`ALTER TABLE service_provider_profiles ADD COLUMN ${colName} ${colDef}`);
          }
        }
        const [docCols] = await sequelize.query('SHOW COLUMNS FROM provider_documents');
        const docSet = new Set(docCols.map((c) => String(c.Field).toLowerCase()));
        for (const [colName, colDef] of PROVIDER_DOCUMENT_KYC_COLUMNS) {
          if (!docSet.has(colName.toLowerCase())) {
            await sequelize.query(`ALTER TABLE provider_documents ADD COLUMN ${colName} ${colDef}`);
          }
        }
      } catch (err) {
        logger.warn(`[ProviderKYC] Schema ensure check skipped/deferred: ${err.message}`);
      }
    })();
  }
  return providerKycSchemaPromise;
};

const formatProviderDocumentRow = (doc) => {
  const plain = doc?.toJSON ? doc.toJSON() : { ...doc };
  const resolvedFileName = plain.file_name || (plain.file_url ? path.basename(String(plain.file_url)) : null);
  const resolvedMime = plain.mime_type || plain.file_type || null;
  return {
    id: plain.id,
    provider_id: plain.provider_id,
    user_id: plain.user_id,
    document_type: plain.document_type,
    document_type_id: plain.document_type_id ?? null,
    doc_code: plain.doc_code || null,
    layer: plain.layer || 'category',
    title: plain.title || plain.document_type || 'Document',
    document_number: plain.document_number ?? null,
    expiry_date: plain.expiry_date ?? null,
    issue_date: plain.issue_date ?? null,
    file_url: plain.file_url,
    file_name: resolvedFileName,
    mime_type: resolvedMime,
    file_type: resolvedMime,
    file_size: plain.file_size != null ? Number(plain.file_size) : null,
    status: plain.status || 'under_review',
    rejection_reason: plain.rejection_reason ?? null,
    admin_remark: plain.admin_remark || plain.rejection_reason || null,
    verified_at: plain.verified_at ?? null,
    metadata: plain.metadata || null,
    created_at: plain.created_at ?? null,
    updatedAt: plain.updatedAt ?? null,
  };
};

const deriveCategoryRuleMeta = (docType) => {
  const code = String(docType?.code || '').toLowerCase();
  const title = String(docType?.name || '').toLowerCase();
  if (code.includes('identity') || title.includes('pan') || title.includes('aadhaar')) {
    return {
      doc_code: title.includes('pan') ? 'PROVIDER_PAN' : 'CAT_IDENTITY_PROOF',
      needs_number: true,
      number_label: 'ID / Document Number',
      number_placeholder: title.includes('pan') ? 'ABCDE1234F' : 'Enter ID Number',
      number_regex: title.includes('pan') ? '^[A-Z]{5}[0-9]{4}[A-Z]{1}$' : null,
    };
  }
  if (code.includes('trade') || code.includes('license')) {
    return {
      doc_code: `CAT_${docType.id}_LICENSE`,
      needs_number: true,
      number_label: 'License / Reg. Number',
      number_placeholder: 'e.g. LIC-2026-XXXX',
      number_regex: null,
    };
  }
  if (code.includes('skill') || code.includes('cert')) {
    return {
      doc_code: `CAT_${docType.id}_CERT`,
      needs_number: true,
      number_label: 'Certificate / Registration No.',
      number_placeholder: 'Optional Certificate No.',
      number_regex: null,
    };
  }
  return {
    doc_code: `CAT_${docType?.id || code.toUpperCase()}`,
    needs_number: false,
    number_label: 'Document Number (Optional)',
    number_placeholder: null,
    number_regex: null,
  };
};

const validateTaxAndBankFields = (fields) => {
  if (fields.pan_number !== undefined && fields.pan_number !== null && String(fields.pan_number).trim() !== '') {
    const pan = String(fields.pan_number).trim().toUpperCase();
    if (!PAN_REGEX.test(pan)) {
      const err = new Error('Invalid PAN format. Expected 10-character PAN (e.g. ABCDE1234F).');
      err.statusCode = 400;
      throw err;
    }
    fields.pan_number = pan;
  }
  const isExempt = fields.gst_exempt === true || fields.gst_exempt === 'true' || fields.gst_exempt === 1;
  if (!isExempt && fields.gstin !== undefined && fields.gstin !== null && String(fields.gstin).trim() !== '') {
    const gst = String(fields.gstin).trim().toUpperCase();
    if (!GSTIN_REGEX.test(gst)) {
      const err = new Error('Invalid 15-character GSTIN format (e.g. 27ABCDE1234F1Z5).');
      err.statusCode = 400;
      throw err;
    }
    fields.gstin = gst;
  }
  if (fields.bank_ifsc !== undefined && fields.bank_ifsc !== null && String(fields.bank_ifsc).trim() !== '') {
    const ifsc = String(fields.bank_ifsc).trim().toUpperCase();
    if (!IFSC_REGEX.test(ifsc)) {
      const err = new Error('Invalid 11-character Bank IFSC code (e.g. SBIN0001234).');
      err.statusCode = 400;
      throw err;
    }
    fields.bank_ifsc = ifsc;
  }
};

export const providerBaseInclude = [
  {
    model: User,
    as: 'user',
    attributes: ['userId', 'userName', 'email', 'phone', 'user_role', 'status'],
  },
  {
    model: ServiceCategory,
    as: 'category',
    attributes: ['serviceCategoryId', 'serviceCategoryName', 'serviceCategoryImage', 'kyc_configured'],
  },
];

export const providerDefaultInclude = [
  {
    model: User,
    as: 'user',
    attributes: ['userId', 'userName', 'email', 'phone', 'user_role', 'status'],
    include: [
      {
        model: UserProfile,
        as: 'profile',
        attributes: ['userProfileId', 'fullName', 'avatarUrl', 'bio', 'locationName'],
      },
    ],
  },
  {
    model: ServiceCategory,
    as: 'category',
    attributes: ['serviceCategoryId', 'serviceCategoryName', 'serviceCategoryImage', 'kyc_configured'],
  },
];

const attachUserProfiles = async (rows) => {
  const list = Array.isArray(rows) ? rows : [rows].filter(Boolean);
  const userIds = Array.from(
    new Set(list.map((r) => r?.user?.userId || r?.user_id).filter(Boolean))
  );
  if (userIds.length === 0) return;

  const profiles = await UserProfile.findAll({
    where: { user_id: { [Op.in]: userIds }, is_deleted: false },
    attributes: ['userProfileId', 'user_id', 'fullName', 'avatarUrl', 'bio', 'locationName', 'isProfileComplete'],
    order: [['isProfileComplete', 'DESC'], ['userProfileId', 'ASC']],
  });

  const profileByUserId = new Map();
  for (const p of profiles) {
    const uid = Number(p.user_id);
    if (!profileByUserId.has(uid)) {
      profileByUserId.set(uid, p);
    }
  }

  for (const row of list) {
    if (row?.user) {
      const uid = Number(row.user.userId ?? row.user_id);
      row.user.setDataValue('profile', profileByUserId.get(uid) || null);
    }
  }
};

const dedupeRowsById = (rows) => {
  const seen = new Set();
  return rows.filter((r) => {
    const key = Number(r?.id);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const getOrCreateProviderProfile = async (userId) => {
  await ensureProviderKycSchemaReady();
  let profile = await ServiceProviderProfile.findOne({
    where: { user_id: userId, is_deleted: false },
    include: providerBaseInclude,
  });

  if (!profile) {
    const user = await User.findOne({ where: { userId, is_deleted: false } });
    const defaultAddr = await UserAddress.findOne({
      where: { user_id: userId, is_deleted: false, is_active: true },
      order: [['is_default', 'DESC'], ['id', 'DESC']],
    }).catch(() => null);

    const initialArea = {
      city: defaultAddr?.city || '',
      state_id: defaultAddr?.state_id || null,
      district_id: defaultAddr?.district_id || null,
      city_id: defaultAddr?.city_id || null,
      locality_id: defaultAddr?.locality_id || null,
      pincode_id: defaultAddr?.pincode_id || null,
      localities: defaultAddr?.locality ? [defaultAddr.locality] : [],
      pincodes: defaultAddr?.pincode ? [defaultAddr.pincode] : [],
      radiusKm: 10,
      centerLatitude: defaultAddr?.latitude != null ? Number(defaultAddr.latitude) : (user?.latitude != null ? Number(user.latitude) : null),
      centerLongitude: defaultAddr?.longitude != null ? Number(defaultAddr.longitude) : (user?.longitude != null ? Number(user.longitude) : null),
      coverageAreas: [],
    };

    profile = await ServiceProviderProfile.create({
      user_id: userId,
      business_name: user ? user.userName : 'Service Professional',
      provider_type: 'Independent Professional',
      rating: 0.00,
      review_count: 0,
      completed_jobs_count: 0,
      is_online: false,
      is_verified: false,
      verification_status: 'notSubmitted',
      languages: [],
      service_area: initialArea,
      availability: {
        weeklySchedule: [
          { dayName: 'Monday', weekday: 1, isWorking: true, startTime: '09:00', endTime: '18:00' },
          { dayName: 'Tuesday', weekday: 2, isWorking: true, startTime: '09:00', endTime: '18:00' },
          { dayName: 'Wednesday', weekday: 3, isWorking: true, startTime: '09:00', endTime: '18:00' },
          { dayName: 'Thursday', weekday: 4, isWorking: true, startTime: '09:00', endTime: '18:00' },
          { dayName: 'Friday', weekday: 5, isWorking: true, startTime: '09:00', endTime: '18:00' },
          { dayName: 'Saturday', weekday: 6, isWorking: true, startTime: '10:00', endTime: '17:00' },
          { dayName: 'Sunday', weekday: 7, isWorking: false, startTime: '10:00', endTime: '14:00' },
        ],
        slotDurationMinutes: 90,
        bufferDurationMinutes: 30,
        maxConcurrentBookings: 1,
        exceptions: [],
      },
    });

    profile = await ServiceProviderProfile.findOne({
      where: { id: profile.id },
      include: providerBaseInclude,
    });
  }

  await attachUserProfiles(profile);
  return profile;
};

export const formatProviderProfileResponse = async (profile) => {
  if (!profile) return null;
  await ensureProviderKycSchemaReady();
  const docRows = await ProviderDocument.findAll({
    where: { provider_id: profile.id, is_deleted: false },
    order: [['created_at', 'DESC']],
  });
  const formattedDocs = docRows.map(formatProviderDocumentRow);
  const verifiedDocs = formattedDocs.filter((d) => String(d.status).toLowerCase() === 'verified').length;
  const pendingDocs = formattedDocs.filter((d) => ['under_review', 'pending', 'pending_review'].includes(String(d.status).toLowerCase())).length;
  const rejectedDocs = formattedDocs.filter((d) => String(d.status).toLowerCase() === 'rejected').length;

  const plain = profile.toJSON ? profile.toJSON() : { ...profile };

  const providerName = plain.user?.profile?.fullName || plain.user?.userName || '';
  const profilePhoto = plain.user?.profile?.avatarUrl || null;
  const trade = plain.category?.serviceCategoryName || '';

  const autoAcceptBookings = Boolean(plain.auto_accept_bookings);
  const emergencyDispatch = plain.priority_emergency_dispatch !== undefined ? Boolean(plain.priority_emergency_dispatch) : true;
  const vacationMode = Boolean(plain.vacation_mode);
  const notificationPreferences = plain.notification_preferences || {
    notifBookings: true,
    notifStatusReminders: true,
    notifReviews: true,
    notifPayouts: true,
  };
  const effectiveRejectionReason = plain.rejection_reason || plain.remark || null;

  const normalizedProvider = {
    id: plain.id,
    userId: plain.user_id,
    name: providerName,
    profilePhoto,
    trade,
    categoryId: plain.service_category_id,
    providerType: plain.provider_type || 'Independent Professional',
    hourlyRate: plain.hourly_rate != null ? Number(plain.hourly_rate) : null,
    isVerified: Boolean(plain.is_verified),
    verificationStatus: plain.verification_status,
    rejectionReason: effectiveRejectionReason,
    businessName: plain.business_name || '',
    serviceArea: plain.service_area,
    experience: plain.experience || '',
    languages: Array.isArray(plain.languages) ? plain.languages : [],
    phone: plain.user?.phone || '',
    email: plain.user?.email || '',
    panNumber: plain.pan_number || null,
    gstin: plain.gstin || null,
    gstExempt: plain.gst_exempt !== undefined ? Boolean(plain.gst_exempt) : true,
    legalEntityType: plain.legal_entity_type || 'individual',
    govIdType: plain.gov_id_type || null,
    govIdNumber: plain.gov_id_number || null,
    bankAccountName: plain.bank_account_name || null,
    bankName: plain.bank_name || null,
    bankAccountNumber: plain.bank_account_number || null,
    bankIfsc: plain.bank_ifsc || null,
    upiId: plain.upi_id || null,
    submittedAt: plain.submitted_at || null,
    reviewedAt: plain.reviewed_at || null,
    termsAccepted: Boolean(plain.terms_accepted),
    autoAcceptBookings,
    emergencyDispatch,
    vacationMode,
    notificationPreferences,
    documents_list: formattedDocs,
  };

  return {
    ...plain,
    rejection_reason: effectiveRejectionReason,
    auto_accept_bookings: autoAcceptBookings,
    autoAcceptBookings,
    priority_emergency_dispatch: emergencyDispatch,
    emergencyDispatch,
    vacation_mode: vacationMode,
    vacationMode,
    notification_preferences: notificationPreferences,
    notificationPreferences,
    operationalPreferences: {
      autoAcceptBookings,
      emergencyDispatch,
      vacationMode,
    },
    fullName: providerName,
    avatarUrl: profilePhoto,
    panNumber: plain.pan_number || null,
    gstExempt: plain.gst_exempt !== undefined ? Boolean(plain.gst_exempt) : true,
    legalEntityType: plain.legal_entity_type || 'individual',
    govIdType: plain.gov_id_type || null,
    govIdNumber: plain.gov_id_number || null,
    bankAccountName: plain.bank_account_name || null,
    bankName: plain.bank_name || null,
    bankAccountNumber: plain.bank_account_number || null,
    bankIfsc: plain.bank_ifsc || null,
    upiId: plain.upi_id || null,
    termsAccepted: Boolean(plain.terms_accepted),
    provider: normalizedProvider,
    kyc: {
      status: plain.verification_status,
      isVerified: Boolean(plain.is_verified),
      rejectionReason: effectiveRejectionReason,
      submittedAt: plain.submitted_at || null,
      reviewedAt: plain.reviewed_at || null,
      totalDocs: formattedDocs.length,
      verifiedDocs,
      pendingDocs,
      rejectedDocs,
    },
    documents: {
      count: formattedDocs.length,
      items: formattedDocs,
    },
    documents_list: formattedDocs,
  };
};

export const updateMyProfile = async (userId, updateData) => {
  await ensureProviderKycSchemaReady();
  const profile = await getOrCreateProviderProfile(userId);
  const { fullName, ...profileFields } = updateData;

  if (fullName !== undefined) {
    let userProfile = await UserProfile.findOne({ where: { user_id: userId } });
    if (!userProfile) {
      await UserProfile.create({
        user_id: userId,
        fullName: fullName ? String(fullName).trim() : null,
        created_by: userId,
      });
    } else {
      await userProfile.update({
        fullName: fullName ? String(fullName).trim() : null,
        updated_by: userId,
        updatedAt: new Date(),
      });
    }
  }

  delete profileFields.is_verified;
  delete profileFields.verification_status;

  // Map camelCase aliases to snake_case columns cleanly
  const aliasMap = {
    businessName: 'business_name',
    category_id: 'service_category_id',
    hourlyRate: 'hourly_rate',
    serviceArea: 'service_area',
    panNumber: 'pan_number',
    gstExempt: 'gst_exempt',
    legalEntityType: 'legal_entity_type',
    govIdType: 'gov_id_type',
    govIdNumber: 'gov_id_number',
    bankAccountName: 'bank_account_name',
    bankName: 'bank_name',
    bankAccountNumber: 'bank_account_number',
    bankIfsc: 'bank_ifsc',
    upiId: 'upi_id',
    termsAccepted: 'terms_accepted',
  };
  for (const [camel, snake] of Object.entries(aliasMap)) {
    if (profileFields[camel] !== undefined) {
      if (profileFields[snake] === undefined) {
        profileFields[snake] = profileFields[camel];
      }
      delete profileFields[camel];
    }
  }

  // Only allow selecting/updating category if profile isn't already verified (onboarding/resubmission flow)
  if (profileFields.service_category_id !== undefined && profile.is_verified) {
    delete profileFields.service_category_id;
  }

  if (profileFields.experience !== undefined && profileFields.experience !== null) {
    profileFields.experience = String(profileFields.experience);
  }
  if (profileFields.autoAcceptBookings !== undefined && profileFields.auto_accept_bookings === undefined) {
    profileFields.auto_accept_bookings = Boolean(profileFields.autoAcceptBookings);
    delete profileFields.autoAcceptBookings;
  }
  if (profileFields.emergencyDispatch !== undefined && profileFields.priority_emergency_dispatch === undefined) {
    profileFields.priority_emergency_dispatch = Boolean(profileFields.emergencyDispatch);
    delete profileFields.emergencyDispatch;
  }
  if (profileFields.vacationMode !== undefined && profileFields.vacation_mode === undefined) {
    profileFields.vacation_mode = Boolean(profileFields.vacationMode);
    delete profileFields.vacationMode;
  }
  if (profileFields.notificationPreferences !== undefined && profileFields.notification_preferences === undefined) {
    profileFields.notification_preferences = profileFields.notificationPreferences;
    delete profileFields.notificationPreferences;
  }
  if (profileFields.terms_accepted === true && !profile.terms_accepted_at) {
    profileFields.terms_accepted_at = new Date();
  }
  if (profileFields.gst_exempt === true) {
    profileFields.gstin = null;
  }

  if (profileFields.is_online !== undefined) {
    const wantsOnline = profileFields.is_online === true || profileFields.is_online === 'true' || profileFields.is_online === 1;
    if (wantsOnline && !profile.is_verified) {
      const onlyPresenceToggle = Object.keys(profileFields).every((k) => k === 'is_online');
      if (onlyPresenceToggle) {
        const err = new Error('Complete Admin KYC verification before going online.');
        err.statusCode = 403;
        err.errorCode = 'KYC_VERIFICATION_REQUIRED';
        throw err;
      }
      profileFields.is_online = false;
    } else {
      profileFields.is_online = wantsOnline;
    }
  }

  validateTaxAndBankFields(profileFields);

  if (Object.keys(profileFields).length > 0) {
    await profile.update({ ...profileFields, updatedAt: new Date() });
  }

  return await getOrCreateProviderProfile(userId);
};

export const getMyServiceArea = async (userId) => {
  const profile = await getOrCreateProviderProfile(userId);
  return profile.service_area || null;
};

export const updateMyServiceArea = async (userId, areaData = {}) => {
  const profile = await getOrCreateProviderProfile(userId);
  const existingArea = typeof profile.service_area === 'string'
    ? (() => { try { return JSON.parse(profile.service_area); } catch (_) { return {}; } })()
    : (profile.service_area || {});

  const locInfo = await businessCoverageService.resolveLocationNames({
    state_id: areaData.state_id,
    district_id: areaData.district_id,
    city_id: areaData.city_id,
    locality_id: areaData.locality_id,
    pincode_id: areaData.pincode_id,
    city: areaData.city ?? existingArea.city,
    pincode: Array.isArray(areaData.pincodes) && areaData.pincodes.length > 0 ? areaData.pincodes[0] : null,
    origin_latitude: areaData.centerLatitude ?? areaData.center_latitude ?? areaData.latitude ?? existingArea.centerLatitude,
    origin_longitude: areaData.centerLongitude ?? areaData.center_longitude ?? areaData.longitude ?? existingArea.centerLongitude,
  }).catch(() => ({}));

  const rawRadius = areaData.resolved_radius_km ?? areaData.custom_radius_km ?? areaData.radiusKm ?? areaData.radius_km ?? existingArea.radiusKm ?? 10;
  const parsedRadius = Number(rawRadius);
  const effectiveRadius = Number.isFinite(parsedRadius) && parsedRadius >= 0.5 ? parsedRadius : 10;

  const incomingAreas = Array.isArray(areaData.coverageAreas)
    ? areaData.coverageAreas
    : (Array.isArray(areaData.coverage_areas) ? areaData.coverage_areas : (Array.isArray(existingArea.coverageAreas) ? existingArea.coverageAreas : []));

  const normalizedCoverageAreas = [];
  for (let i = 0; i < incomingAreas.length; i++) {
    const a = incomingAreas[i];
    if (!a || typeof a !== 'object') continue;
    const areaLoc = await businessCoverageService.resolveLocationNames({
      state_id: a.state_id ?? areaData.state_id,
      district_id: a.district_id ?? areaData.district_id,
      city_id: a.city_id ?? areaData.city_id ?? locInfo.city_id,
      locality_id: a.locality_id,
      pincode_id: a.pincode_id,
      city: a.city_name ?? a.city ?? areaData.city ?? locInfo.city_name,
      locality: a.locality_name ?? a.locality ?? a.area_name,
      pincode: a.pincode,
      origin_latitude: a.origin_latitude ?? locInfo.latitude,
      origin_longitude: a.origin_longitude ?? locInfo.longitude,
    }).catch(() => ({}));

    const aRadiusRaw = a.resolved_radius_km ?? a.custom_radius_km ?? a.radius_km ?? effectiveRadius;
    const aRadiusParsed = Number(aRadiusRaw);
    normalizedCoverageAreas.push({
      ...a,
      city_id: a.city_id ?? areaLoc.city_id ?? null,
      locality_id: a.locality_id ?? areaLoc.locality_id ?? null,
      pincode_id: a.pincode_id ?? areaLoc.pincode_id ?? null,
      origin_latitude: a.origin_latitude ?? areaLoc.latitude ?? null,
      origin_longitude: a.origin_longitude ?? areaLoc.longitude ?? null,
      resolved_radius_km: (Number.isFinite(aRadiusParsed) && aRadiusParsed >= 0.5) ? aRadiusParsed : effectiveRadius,
    });
  }

  const normalizedServiceArea = {
    city: (areaData.city ?? locInfo.city_name ?? existingArea.city ?? '').toString().trim(),
    state_id: areaData.state_id ?? locInfo.state_id ?? existingArea.state_id ?? null,
    district_id: areaData.district_id ?? locInfo.district_id ?? existingArea.district_id ?? null,
    city_id: areaData.city_id ?? locInfo.city_id ?? existingArea.city_id ?? null,
    locality_id: areaData.locality_id ?? locInfo.locality_id ?? existingArea.locality_id ?? null,
    pincode_id: areaData.pincode_id ?? locInfo.pincode_id ?? existingArea.pincode_id ?? null,
    localities: Array.isArray(areaData.localities) ? areaData.localities : (existingArea.localities || []),
    pincodes: Array.isArray(areaData.pincodes) ? areaData.pincodes : (existingArea.pincodes || []),
    radiusKm: effectiveRadius,
    centerLatitude: (areaData.centerLatitude ?? locInfo.latitude ?? existingArea.centerLatitude) != null
      ? Number(areaData.centerLatitude ?? locInfo.latitude ?? existingArea.centerLatitude)
      : null,
    centerLongitude: (areaData.centerLongitude ?? locInfo.longitude ?? existingArea.centerLongitude) != null
      ? Number(areaData.centerLongitude ?? locInfo.longitude ?? existingArea.centerLongitude)
      : null,
    coverageAreas: normalizedCoverageAreas,
  };

  await profile.update({ service_area: normalizedServiceArea, updatedAt: new Date() });
  return profile.service_area;
};

export const getMyAvailability = async (userId) => {
  const profile = await getOrCreateProviderProfile(userId);
  return profile.availability || {
    weeklySchedule: [
      { dayName: 'Monday', weekday: 1, isWorking: true, startTime: '09:00', endTime: '18:00' },
      { dayName: 'Tuesday', weekday: 2, isWorking: true, startTime: '09:00', endTime: '18:00' },
      { dayName: 'Wednesday', weekday: 3, isWorking: true, startTime: '09:00', endTime: '18:00' },
      { dayName: 'Thursday', weekday: 4, isWorking: true, startTime: '09:00', endTime: '18:00' },
      { dayName: 'Friday', weekday: 5, isWorking: true, startTime: '09:00', endTime: '18:00' },
      { dayName: 'Saturday', weekday: 6, isWorking: true, startTime: '10:00', endTime: '17:00' },
      { dayName: 'Sunday', weekday: 7, isWorking: false, startTime: '10:00', endTime: '14:00' },
    ],
    slotDurationMinutes: 90,
    bufferDurationMinutes: 30,
    maxConcurrentBookings: 1,
    exceptions: [],
  };
};

export const updateMyAvailability = async (userId, availabilityData) => {
  const profile = await getOrCreateProviderProfile(userId);
  await profile.update({ availability: availabilityData, updatedAt: new Date() });
  return profile.availability;
};

const roundCurrency = (val) => {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
};

const toIstIsoString = (raw) => {
  if (!raw) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const istMs = raw.getTime() + 5.5 * 3600 * 1000;
    const d = new Date(istMs);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+05:30`;
  }
  const s = String(raw).trim();
  if (!s) return null;
  // MySQL dateStrings format: "YYYY-MM-DD HH:mm:ss" stored in +05:30
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    return `${s.replace(' ', 'T')}+05:30`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return `${s}T00:00:00+05:30`;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return s;
  return toIstIsoString(parsed);
};

const parseIstDateParts = (raw) => {
  const iso = toIstIsoString(raw);
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  const ist = new Date(parsed.getTime() + 5.5 * 3600 * 1000);
  return {
    epochMs: parsed.getTime(),
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth() + 1,
    day: ist.getUTCDate(),
    hour: ist.getUTCHours(),
    weekday: ist.getUTCDay() === 0 ? 7 : ist.getUTCDay(), // 1=Mon .. 7=Sun
  };
};

const resolveProviderPayoutAccountLabel = (profile, paymentMode) => {
  const acctNo = String(profile?.bank_account_number || '').trim();
  const bankName = String(profile?.bank_name || '').trim();
  const upi = String(profile?.upi_id || '').trim();
  if (acctNo.length >= 4) {
    const last4 = acctNo.slice(-4);
    return `${bankName || 'Verified Bank'} ••••${last4}`;
  }
  if (upi) {
    return `UPI • ${upi}`;
  }
  if (String(paymentMode || '').toLowerCase() === 'cod') {
    return 'Cash Collected at Doorstep';
  }
  return 'Bank / UPI Payout Pending Setup';
};

const ACTIVE_BOOKING_STATUSES = new Set([
  'confirmed',
  'accepted',
  'scheduled',
  'on_the_way',
  'started',
  'in_progress',
]);

const IN_EXECUTION_STATUSES = new Set([
  'on_the_way',
  'started',
  'in_progress',
]);

const PENDING_BOOKING_STATUSES = new Set([
  'pending',
  'requested',
  'reschedule_requested',
]);

const CANCELLED_BOOKING_STATUSES = new Set([
  'cancelled',
  'rejected',
  'declined',
]);

const computeBookingFinancials = (b, fallbackCommissionPercent = 10.0) => {
  const snap = b.price_snapshot && typeof b.price_snapshot === 'object' ? b.price_snapshot : null;
  const grossAmount = roundCurrency(
    b.amount != null ? Number(b.amount) : (snap?.customer_payable ?? snap?.final_amount_charged ?? 0),
  );
  const subtotalAmount = roundCurrency(
    snap?.subtotal != null ? Number(snap.subtotal) : grossAmount,
  );
  const baseServiceAmount = roundCurrency(
    snap?.base_service_amount != null ? Number(snap.base_service_amount) : subtotalAmount,
  );
  const effectiveServiceAmount = roundCurrency(
    snap?.effective_service_amount != null ? Number(snap.effective_service_amount) : baseServiceAmount,
  );
  const addonsAmount = roundCurrency(snap?.addons_amount ?? 0);
  const materialCharge = roundCurrency(snap?.material_charge ?? 0);
  const platformFee = roundCurrency(snap?.platform_fee ?? 0);
  const taxRatePercent = roundCurrency(snap?.tax_rate_percent ?? 0);
  const taxAmount = roundCurrency(snap?.tax_amount ?? snap?.gst_amount ?? 0);
  const discountAmount = roundCurrency(snap?.discount_amount ?? 0);
  const deductionsAmount = roundCurrency(snap?.applicable_deductions ?? 0);
  const commissionAmount = roundCurrency(
    snap?.platform_commission != null
      ? Number(snap.platform_commission)
      : subtotalAmount * (Number(fallbackCommissionPercent) / 100),
  );
  const paymentMode = String(b.payment_mode || 'cod').toLowerCase().trim();
  const paymentStatus = String(b.payment_status || 'pending').toLowerCase().trim();
  const isRefunded = paymentStatus === 'refunded';
  const rawNetPayout = snap?.provider_earnings != null
    ? Number(snap.provider_earnings)
    : Math.max(0, subtotalAmount - commissionAmount - deductionsAmount);
  const netPayout = isRefunded ? 0.0 : roundCurrency(rawNetPayout);

  return {
    snap,
    grossAmount,
    subtotalAmount,
    baseServiceAmount,
    effectiveServiceAmount,
    addonsAmount,
    materialCharge,
    platformFee,
    taxRatePercent,
    taxAmount,
    discountAmount,
    deductionsAmount,
    commissionAmount,
    paymentMode,
    paymentStatus,
    isRefunded,
    netPayout,
  };
};

export const getMyOverviewStats = async (userId) => {
  const profile = await getOrCreateProviderProfile(userId);

  const totalServices = await ServiceListing.count({
    where: { provider_id: profile.id, is_deleted: false },
  });

  const bookings = await ServiceBooking.findAll({
    where: { provider_id: profile.id, is_deleted: false },
    attributes: ['id', 'status', 'amount', 'price_snapshot', 'payment_mode', 'payment_status'],
  });

  const governance = await getLiveBookingGovernance().catch(() => ({ platform_commission_percent: 10.0 }));
  const fallbackCommissionPercent = Number(governance?.platform_commission_percent ?? 10.0);

  let pendingBookings = 0;
  let upcomingBookings = 0;
  let activeBookings = 0;
  let completedBookings = 0;
  let cancelledBookings = 0;
  let earnings = 0.0;
  let netEarnings = 0.0;

  for (const b of bookings) {
    const s = String(b.status || '').toLowerCase().trim();
    if (PENDING_BOOKING_STATUSES.has(s)) {
      pendingBookings++;
    } else if (ACTIVE_BOOKING_STATUSES.has(s)) {
      upcomingBookings++;
      if (IN_EXECUTION_STATUSES.has(s)) {
        activeBookings++;
      }
    } else if (s === 'completed') {
      completedBookings++;
      const fin = computeBookingFinancials(b, fallbackCommissionPercent);
      if (!fin.isRefunded) {
        earnings += fin.grossAmount;
      }
      netEarnings += fin.netPayout;
    } else if (CANCELLED_BOOKING_STATUSES.has(s)) {
      cancelledBookings++;
    }
  }

  return {
    totalServices,
    totalBookings: bookings.length,
    pendingBookings,
    upcomingBookings,
    activeBookings,
    completedBookings,
    cancelledBookings,
    rating: Number(profile.rating || 0.0),
    earnings: roundCurrency(earnings),
    netEarnings: roundCurrency(netEarnings),
  };
};

export const getMyEarnings = async (userId, query = {}) => {
  const profile = await getOrCreateProviderProfile(userId);
  const governance = await getLiveBookingGovernance().catch(() => ({ platform_commission_percent: 10.0 }));
  const fallbackCommissionPercent = Number(governance?.platform_commission_percent ?? 10.0);

  const allBookings = await ServiceBooking.findAll({
    where: { provider_id: profile.id, is_deleted: false },
    include: [
      {
        model: ServiceListing,
        as: 'listing',
        attributes: ['id', 'title', 'price', 'duration', 'category_id'],
        include: [
          {
            model: ServiceCategory,
            as: 'category',
            attributes: ['serviceCategoryId', 'serviceCategoryName'],
          },
        ],
      },
      {
        model: User,
        as: 'user',
        attributes: ['userId', 'userName', 'phone', 'email'],
      },
      {
        model: ServiceBookingTimeline,
        as: 'timelines',
        attributes: ['id', 'status', 'actor_role', 'notes', 'created_at'],
      },
    ],
    order: [['completed_at', 'DESC'], ['created_at', 'DESC'], ['id', 'DESC']],
  });

  const nowParts = parseIstDateParts(new Date());
  const startOfTodayMs = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day, 0, 0, 0) - 5.5 * 3600 * 1000;
  const endOfTodayMs = startOfTodayMs + 24 * 3600 * 1000;
  const startOfWeekMs = startOfTodayMs - (nowParts.weekday - 1) * 24 * 3600 * 1000;
  const endOfWeekMs = startOfWeekMs + 7 * 24 * 3600 * 1000;
  const startOfMonthMs = Date.UTC(nowParts.year, nowParts.month - 1, 1, 0, 0, 0) - 5.5 * 3600 * 1000;
  const endOfMonthMs = Date.UTC(nowParts.year, nowParts.month, 1, 0, 0, 0) - 5.5 * 3600 * 1000;
  const startOfYearMs = Date.UTC(nowParts.year, 0, 1, 0, 0, 0) - 5.5 * 3600 * 1000;
  const endOfYearMs = Date.UTC(nowParts.year + 1, 0, 1, 0, 0, 0) - 5.5 * 3600 * 1000;

  const isInPeriod = (parts, periodKey) => {
    if (!parts) return periodKey === 'all';
    switch (periodKey) {
      case 'today':
      case 'day':
        return parts.epochMs >= startOfTodayMs && parts.epochMs < endOfTodayMs;
      case 'week':
        return parts.epochMs >= startOfWeekMs && parts.epochMs < endOfWeekMs;
      case 'month':
        return parts.epochMs >= startOfMonthMs && parts.epochMs < endOfMonthMs;
      case 'year':
        return parts.epochMs >= startOfYearMs && parts.epochMs < endOfYearMs;
      case 'all':
      default:
        return true;
    }
  };

  const enrichedTransactions = [];
  const bookingRecordsWithPeriodParts = [];
  const liveCounts = {
    totalBookings: allBookings.length,
    completedBookings: 0,
    activeBookings: 0,
    inExecutionBookings: 0,
    pendingBookings: 0,
    cancelledBookings: 0,
  };

  for (const b of allBookings) {
    const statusNorm = String(b.status || '').toLowerCase().trim();
    const isCompleted = statusNorm === 'completed';
    if (isCompleted) {
      liveCounts.completedBookings++;
    } else if (ACTIVE_BOOKING_STATUSES.has(statusNorm)) {
      liveCounts.activeBookings++;
      if (IN_EXECUTION_STATUSES.has(statusNorm)) {
        liveCounts.inExecutionBookings++;
      }
    } else if (PENDING_BOOKING_STATUSES.has(statusNorm)) {
      liveCounts.pendingBookings++;
    } else if (CANCELLED_BOOKING_STATUSES.has(statusNorm)) {
      liveCounts.cancelledBookings++;
    }

    const activityRawDate = isCompleted
      ? (b.completed_at || b.paid_at || b.updatedAt || b.scheduled_at || b.created_at)
      : (b.updatedAt || b.scheduled_at || b.created_at);
    const activityParts = parseIstDateParts(activityRawDate);

    bookingRecordsWithPeriodParts.push({ booking: b, statusNorm, parts: activityParts });

    if (!isCompleted) continue;

    const {
      snap,
      grossAmount,
      subtotalAmount,
      baseServiceAmount,
      effectiveServiceAmount,
      addonsAmount,
      materialCharge,
      platformFee,
      taxRatePercent,
      taxAmount,
      discountAmount,
      deductionsAmount,
      commissionAmount,
      paymentMode,
      paymentStatus,
      isRefunded,
      netPayout,
    } = computeBookingFinancials(b, fallbackCommissionPercent);

    let txStatus = 'settled';
    let settlementLabel = 'Cash Collected (COD)';
    if (isRefunded) {
      txStatus = 'refunded';
      settlementLabel = 'Refunded';
    } else if (paymentStatus === 'paid' || paymentMode === 'razorpay' || paymentMode === 'online' || paymentMode === 'upi' || paymentMode === 'card') {
      if (paymentStatus === 'paid') {
        txStatus = 'settled';
        settlementLabel = 'Paid Online (Razorpay)';
      } else {
        txStatus = 'pending';
        settlementLabel = 'Pending Online Settlement';
      }
    }

    const txnDateIso = toIstIsoString(b.completed_at || b.paid_at || b.updatedAt || b.scheduled_at || b.created_at);
    const sortedTimelines = Array.isArray(b.timelines)
      ? [...b.timelines]
          .sort((a, c) => new Date(toIstIsoString(a.created_at) || 0) - new Date(toIstIsoString(c.created_at) || 0))
          .map((t) => ({
            id: Number(t.id),
            status: t.status,
            actor_role: t.actor_role || null,
            notes: t.notes || null,
            created_at: toIstIsoString(t.created_at),
          }))
      : [];

    const addonsList = Array.isArray(snap?.selected_addons)
      ? snap.selected_addons
      : (Array.isArray(snap?.selected_addon_names)
          ? snap.selected_addon_names.map((name) => ({ name: String(name), price: null }))
          : []);

    enrichedTransactions.push({
      id: `TXN-${b.id}`,
      booking_id: Number(b.id),
      booking_reference: b.booking_reference || `SG-SRV-${String(b.id).padStart(4, '0')}`,
      service_title: b.listing?.title || snap?.title || 'Service Job',
      category_name: b.listing?.category?.serviceCategoryName || null,
      customer_name: b.user?.userName || 'Verified Resident',
      customer_phone: b.user?.phone || null,
      customer_email: b.user?.email || null,
      service_address: b.service_address || snap?.coverage_snapshot?.service_address || null,
      time_slot: b.time_slot || null,
      notes: b.notes || null,
      scheduled_at: toIstIsoString(b.scheduled_at),
      started_at: toIstIsoString(b.started_at),
      completed_at: toIstIsoString(b.completed_at),
      created_at: toIstIsoString(b.created_at),
      paid_at: toIstIsoString(b.paid_at),
      date: txnDateIso,
      gross_amount: grossAmount,
      amount: grossAmount,
      subtotal_amount: subtotalAmount,
      base_service_amount: baseServiceAmount,
      effective_service_amount: effectiveServiceAmount,
      package_name: snap?.selected_package_name || snap?.selected_package?.name || null,
      package_price: snap?.selected_package_price ?? snap?.selected_package?.price ?? null,
      addons: addonsList,
      addons_amount: addonsAmount,
      material_charge: materialCharge,
      platform_fee: platformFee,
      tax_rate_percent: taxRatePercent,
      tax_amount: taxAmount,
      discount_amount: discountAmount,
      commission_amount: commissionAmount,
      deductions_amount: deductionsAmount,
      net_payout: netPayout,
      payment_mode: paymentMode,
      payment_status: paymentStatus,
      razorpay_order_id: b.razorpay_order_id || null,
      razorpay_payment_id: b.razorpay_payment_id || null,
      refund_status: b.refund_status || null,
      refund_amount: b.refund_amount != null ? roundCurrency(b.refund_amount) : 0,
      status: txStatus,
      settlement_label: settlementLabel,
      payout_account: resolveProviderPayoutAccountLabel(profile, paymentMode),
      doorstep_pin_verified: Boolean(b.doorstep_pin_verified),
      duration_label: snap?.duration_label || b.listing?.duration || null,
      distance_km: snap?.distance_km ?? snap?.coverage_snapshot?.distance_km ?? null,
      timelines: sortedTimelines,
      price_snapshot: snap,
      _parts: activityParts,
    });
  }

  enrichedTransactions.sort((a, b) => {
    const ta = a._parts?.epochMs ?? 0;
    const tb = b._parts?.epochMs ?? 0;
    if (tb !== ta) return tb - ta;
    return b.booking_id - a.booking_id;
  });

  const buildPeriodSummary = (periodKey) => {
    const periodTxns = enrichedTransactions.filter((tx) => isInPeriod(tx._parts, periodKey));
    const periodBookings = bookingRecordsWithPeriodParts.filter((row) => {
      if (periodKey === 'all') return true;
      // Live in-execution jobs belong to Today's active workload even if originally scheduled earlier
      if (periodKey === 'today' && IN_EXECUTION_STATUSES.has(row.statusNorm)) {
        return true;
      }
      return isInPeriod(row.parts, periodKey);
    });

    let completedBookings = 0;
    let activeBookings = 0;
    let pendingBookings = 0;
    let cancelledBookings = 0;

    for (const row of periodBookings) {
      const s = row.statusNorm;
      if (s === 'completed') {
        completedBookings++;
      } else if (ACTIVE_BOOKING_STATUSES.has(s)) {
        activeBookings++;
      } else if (PENDING_BOOKING_STATUSES.has(s)) {
        pendingBookings++;
      } else if (CANCELLED_BOOKING_STATUSES.has(s)) {
        cancelledBookings++;
      }
    }

    const netEarnings = roundCurrency(periodTxns.reduce((sum, tx) => sum + tx.net_payout, 0));
    const grossAmount = roundCurrency(
      periodTxns.filter((tx) => tx.status !== 'refunded').reduce((sum, tx) => sum + tx.gross_amount, 0),
    );
    const subtotalAmount = roundCurrency(
      periodTxns.filter((tx) => tx.status !== 'refunded').reduce((sum, tx) => sum + tx.subtotal_amount, 0),
    );
    const commissionAmount = roundCurrency(
      periodTxns.filter((tx) => tx.status !== 'refunded').reduce((sum, tx) => sum + tx.commission_amount, 0),
    );
    const taxAmount = roundCurrency(
      periodTxns.filter((tx) => tx.status !== 'refunded').reduce((sum, tx) => sum + tx.tax_amount, 0),
    );
    const platformFeeAmount = roundCurrency(
      periodTxns.filter((tx) => tx.status !== 'refunded').reduce((sum, tx) => sum + tx.platform_fee, 0),
    );
    const settledAmount = roundCurrency(periodTxns.filter((tx) => tx.status === 'settled').reduce((sum, tx) => sum + tx.net_payout, 0));
    const pendingSettlementAmount = roundCurrency(periodTxns.filter((tx) => tx.status === 'pending').reduce((sum, tx) => sum + tx.net_payout, 0));
    const codCollectedAmount = roundCurrency(periodTxns.filter((tx) => tx.payment_mode === 'cod' && tx.status !== 'refunded').reduce((sum, tx) => sum + tx.net_payout, 0));
    const onlinePaidAmount = roundCurrency(periodTxns.filter((tx) => tx.payment_mode !== 'cod' && tx.payment_status === 'paid').reduce((sum, tx) => sum + tx.net_payout, 0));
    const paidTxCount = periodTxns.filter((tx) => tx.status !== 'refunded').length;
    const avgOrderValue = paidTxCount > 0 ? roundCurrency(netEarnings / paidTxCount) : 0;

    return {
      period: periodKey,
      netEarnings,
      grossAmount,
      subtotalAmount,
      commissionAmount,
      taxAmount,
      platformFeeAmount,
      totalBookings: periodBookings.length,
      completedBookings,
      activeBookings,
      pendingBookings,
      liveActiveBookings: liveCounts.activeBookings,
      livePendingBookings: liveCounts.pendingBookings,
      cancelledBookings,
      transactionsCount: periodTxns.length,
      avgOrderValue,
      settledAmount,
      pendingSettlementAmount,
      codCollectedAmount,
      onlinePaidAmount,
    };
  };

  const summaries = {
    today: buildPeriodSummary('today'),
    week: buildPeriodSummary('week'),
    month: buildPeriodSummary('month'),
    year: buildPeriodSummary('year'),
    all: buildPeriodSummary('all'),
  };

  // Build real DB trend buckets for every time filter
  const buildTrends = () => {
    const todaySlots = [
      { label: '12A', startH: 0, endH: 4, earnings: 0, bookings: 0 },
      { label: '4A', startH: 4, endH: 8, earnings: 0, bookings: 0 },
      { label: '8A', startH: 8, endH: 12, earnings: 0, bookings: 0 },
      { label: '12P', startH: 12, endH: 16, earnings: 0, bookings: 0 },
      { label: '4P', startH: 16, endH: 20, earnings: 0, bookings: 0 },
      { label: '8P', startH: 20, endH: 24, earnings: 0, bookings: 0 },
    ];
    for (const row of bookingRecordsWithPeriodParts) {
      if (isInPeriod(row.parts, 'today')) {
        const idx = Math.min(5, Math.floor((row.parts?.hour ?? 0) / 4));
        todaySlots[idx].bookings++;
      }
    }
    for (const tx of enrichedTransactions) {
      if (isInPeriod(tx._parts, 'today')) {
        const idx = Math.min(5, Math.floor((tx._parts?.hour ?? 0) / 4));
        todaySlots[idx].earnings = roundCurrency(todaySlots[idx].earnings + tx.net_payout);
      }
    }

    const weekLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const weekSlots = weekLabels.map((label) => ({ label, earnings: 0, bookings: 0 }));
    for (const row of bookingRecordsWithPeriodParts) {
      if (isInPeriod(row.parts, 'week')) {
        const idx = Math.max(0, Math.min(6, (row.parts?.weekday ?? 1) - 1));
        weekSlots[idx].bookings++;
      }
    }
    for (const tx of enrichedTransactions) {
      if (isInPeriod(tx._parts, 'week')) {
        const idx = Math.max(0, Math.min(6, (tx._parts?.weekday ?? 1) - 1));
        weekSlots[idx].earnings = roundCurrency(weekSlots[idx].earnings + tx.net_payout);
      }
    }

    const monthSlots = ['W1', 'W2', 'W3', 'W4'].map((label) => ({ label, earnings: 0, bookings: 0 }));
    const getWeekBucket = (day) => (day <= 7 ? 0 : (day <= 14 ? 1 : (day <= 21 ? 2 : 3)));
    for (const row of bookingRecordsWithPeriodParts) {
      if (isInPeriod(row.parts, 'month')) {
        const idx = getWeekBucket(row.parts?.day ?? 1);
        monthSlots[idx].bookings++;
      }
    }
    for (const tx of enrichedTransactions) {
      if (isInPeriod(tx._parts, 'month')) {
        const idx = getWeekBucket(tx._parts?.day ?? 1);
        monthSlots[idx].earnings = roundCurrency(monthSlots[idx].earnings + tx.net_payout);
      }
    }

    const monthShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const yearSlots = monthShort.map((label) => ({ label, earnings: 0, bookings: 0 }));
    for (const row of bookingRecordsWithPeriodParts) {
      if (isInPeriod(row.parts, 'year')) {
        const idx = Math.max(0, Math.min(11, (row.parts?.month ?? 1) - 1));
        yearSlots[idx].bookings++;
      }
    }
    for (const tx of enrichedTransactions) {
      if (isInPeriod(tx._parts, 'year')) {
        const idx = Math.max(0, Math.min(11, (tx._parts?.month ?? 1) - 1));
        yearSlots[idx].earnings = roundCurrency(yearSlots[idx].earnings + tx.net_payout);
      }
    }

    // All-time: group by month-year across observed data (or current year quarters if empty)
    const allBucketsMap = new Map();
    for (const row of bookingRecordsWithPeriodParts) {
      if (!row.parts) continue;
      const key = `${row.parts.year}-${String(row.parts.month).padStart(2, '0')}`;
      const label = `${monthShort[row.parts.month - 1]} '${String(row.parts.year).slice(-2)}`;
      if (!allBucketsMap.has(key)) allBucketsMap.set(key, { key, label, earnings: 0, bookings: 0 });
      allBucketsMap.get(key).bookings++;
    }
    for (const tx of enrichedTransactions) {
      if (!tx._parts) continue;
      const key = `${tx._parts.year}-${String(tx._parts.month).padStart(2, '0')}`;
      const label = `${monthShort[tx._parts.month - 1]} '${String(tx._parts.year).slice(-2)}`;
      if (!allBucketsMap.has(key)) allBucketsMap.set(key, { key, label, earnings: 0, bookings: 0 });
      const b = allBucketsMap.get(key);
      b.earnings = roundCurrency(b.earnings + tx.net_payout);
    }
    let allSlots = Array.from(allBucketsMap.values())
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(-8)
      .map(({ label, earnings, bookings }) => ({ label, earnings, bookings }));
    if (allSlots.length === 0) {
      allSlots = monthShort.slice(Math.max(0, nowParts.month - 4), nowParts.month).map((m) => ({
        label: m,
        earnings: 0,
        bookings: 0,
      }));
    }

    return {
      today: todaySlots.map(({ label, earnings, bookings }) => ({ label, earnings, bookings })),
      week: weekSlots,
      month: monthSlots,
      year: yearSlots,
      all: allSlots,
    };
  };

  const rawPeriod = String(query?.period || 'all').toLowerCase().trim();
  const normalizedPeriod = ['today', 'day'].includes(rawPeriod)
    ? 'today'
    : (['week', 'month', 'year', 'all'].includes(rawPeriod) ? rawPeriod : 'all');

  const statusFilter = String(query?.status || 'all').toLowerCase().trim();
  const cleanTransactions = enrichedTransactions
    .filter((tx) => {
      if (normalizedPeriod !== 'all' && !isInPeriod(tx._parts, normalizedPeriod)) return false;
      if (statusFilter !== 'all' && tx.status !== statusFilter && tx.payment_status !== statusFilter) return false;
      return true;
    })
    .map(({ _parts, ...tx }) => tx);

  const allCleanTransactions = enrichedTransactions.map(({ _parts, ...tx }) => tx);
  const limitNum = Math.min(Math.max(Number(query?.limit) || 200, 1), 500);
  const offsetNum = Math.max(Number(query?.offset) || 0, 0);

  return {
    // Backwards-compatible fields preserved for existing integrations & tests:
    totalEarnings: summaries.all.grossAmount,
    completedJobs: summaries.all.completedBookings,
    recentPayouts: allCleanTransactions.slice(offsetNum, offsetNum + limitNum),
    // Enterprise DB-backed fields:
    totalGrossEarnings: summaries.all.grossAmount,
    totalSubtotalEarnings: summaries.all.subtotalAmount,
    totalCommission: summaries.all.commissionAmount,
    totalNetEarnings: summaries.all.netEarnings,
    commissionRatePercent: fallbackCommissionPercent,
    currency: 'INR',
    bankConfigured: Boolean(profile.bank_account_number || profile.upi_id),
    payoutAccountSummary: resolveProviderPayoutAccountLabel(profile, 'online'),
    period: normalizedPeriod,
    periodSummary: summaries[normalizedPeriod],
    liveCounts,
    summaries,
    trends: buildTrends(),
    transactions: cleanTransactions.slice(offsetNum, offsetNum + limitNum),
    allTransactionsCount: allCleanTransactions.length,
  };
};

export const getAllProfiles = async ({
  category_id,
  is_verified,
  is_online,
  verification_status,
  search,
  page = 1,
  limit = 20,
} = {}) => {
  await ensureProviderKycSchemaReady();
  const where = { is_deleted: false };
  if (category_id) where.service_category_id = category_id;
  if (is_verified !== undefined && is_verified !== '') {
    where.is_verified = is_verified === true || is_verified === 'true' || is_verified === 1 || is_verified === '1';
  }
  if (is_online !== undefined && is_online !== '') {
    where.is_online = is_online === true || is_online === 'true' || is_online === 1 || is_online === '1';
  }
  if (verification_status && verification_status !== 'all') {
    const statusFilter = String(verification_status).trim();
    if (statusFilter === 'pending') {
      where.verification_status = { [Op.in]: ['underReview', 'under_review', 'pending', 'notSubmitted', 'not_submitted'] };
    } else if (statusFilter === 'underReview' || statusFilter === 'under_review') {
      where.verification_status = { [Op.in]: ['underReview', 'under_review', 'pending'] };
    } else if (statusFilter === 'actionRequired' || statusFilter === 'action_required') {
      where.verification_status = { [Op.in]: ['actionRequired', 'action_required'] };
    } else if (statusFilter === 'notSubmitted' || statusFilter === 'not_submitted') {
      where.verification_status = { [Op.in]: ['notSubmitted', 'not_submitted'] };
    } else if (statusFilter === 'verified' || statusFilter === 'approved') {
      where.verification_status = { [Op.in]: ['verified', 'approved'] };
    } else {
      where.verification_status = statusFilter;
    }
  }
  if (search && String(search).trim() !== '') {
    const q = String(search).trim();
    const matchingUsers = await User.findAll({
      where: {
        is_deleted: false,
        [Op.or]: [
          { userName: { [Op.like]: `%${q}%` } },
          { phone: { [Op.like]: `%${q}%` } },
          { email: { [Op.like]: `%${q}%` } },
        ],
      },
      attributes: ['userId'],
    });
    const matchingUserIds = matchingUsers.map((u) => u.userId).filter(Boolean);
    where[Op.or] = [
      { business_name: { [Op.like]: `%${q}%` } },
      { description: { [Op.like]: `%${q}%` } },
      { pan_number: { [Op.like]: `%${q}%` } },
      { gstin: { [Op.like]: `%${q}%` } },
      ...(matchingUserIds.length > 0 ? [{ user_id: { [Op.in]: matchingUserIds } }] : []),
    ];
  }

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Number(limit) || 20);
  const offset = (safePage - 1) * safeLimit;
  const orderClause = verification_status !== undefined
    ? [['submitted_at', 'DESC'], ['created_at', 'DESC']]
    : [['rating', 'DESC'], ['created_at', 'DESC']];

  const result = await ServiceProviderProfile.findAndCountAll({
    where,
    include: providerBaseInclude,
    distinct: true,
    order: orderClause,
    limit: safeLimit,
    offset,
  });

  result.rows = dedupeRowsById(result.rows);
  await attachUserProfiles(result.rows);

  const providerIds = result.rows.map((r) => r.id).filter(Boolean);
  if (providerIds.length > 0) {
    const docs = await ProviderDocument.findAll({
      where: { provider_id: { [Op.in]: providerIds }, is_deleted: false },
      order: [['created_at', 'DESC']],
    });
    const docsByProvider = new Map();
    for (const d of docs) {
      const formatted = formatProviderDocumentRow(d);
      const pid = Number(formatted.provider_id);
      if (!docsByProvider.has(pid)) docsByProvider.set(pid, []);
      docsByProvider.get(pid).push(formatted);
    }
    for (const row of result.rows) {
      row.setDataValue('documents', docsByProvider.get(Number(row.id)) || []);
    }
  }

  return result;
};

export const getProfileById = async (id) => {
  const profile = await ServiceProviderProfile.findOne({
    where: { id, is_deleted: false },
    include: providerBaseInclude,
  });
  await attachUserProfiles(profile);
  return profile;
};

export const updateProfile = async (id, updateData) => {
  const profile = await ServiceProviderProfile.findOne({ where: { id, is_deleted: false } });
  if (!profile) return null;
  return await profile.update({ ...updateData, updatedAt: new Date() });
};

export const softDeleteProfile = async (id, deletedRemarks, updated_by) => {
  const profile = await ServiceProviderProfile.findOne({ where: { id, is_deleted: false } });
  if (!profile) return null;
  return await profile.update({ is_deleted: true, deletedRemarks, updated_by, updatedAt: new Date() });
};

export const bulkSoftDeleteProfiles = async (ids, deletedRemarks, updated_by) => {
  return await ServiceProviderProfile.update(
    { is_deleted: true, deletedRemarks, updated_by, updatedAt: new Date() },
    { where: { id: ids, is_deleted: false } }
  );
};

export const getPendingVerifications = async () => {
  const profiles = await ServiceProviderProfile.findAll({
    where: {
      is_deleted: false,
      verification_status: { [Op.in]: ['underReview', 'actionRequired'] }
    },
    include: providerBaseInclude,
  });
  const unique = dedupeRowsById(profiles);
  await attachUserProfiles(unique);
  return unique;
};

export const verifyProfile = async (id, { is_verified, verification_status, remarks }, adminUserId) => {
  const profile = await ServiceProviderProfile.findOne({
    where: { id, is_deleted: false },
    include: providerBaseInclude,
  });
  if (!profile) return null;
  await attachUserProfiles(profile);

  // Strict Server-Side Verification Gate when setting is_verified = true or status = 'verified'
  if (is_verified || verification_status === 'verified') {
    if (!profile.service_category_id) {
      const error = new Error('Cannot verify provider: No trade category registered on profile.');
      error.statusCode = 400;
      throw error;
    }

    const category = await ServiceCategory.findOne({
      where: { serviceCategoryId: profile.service_category_id, is_deleted: false },
    });
    if (!category) {
      const error = new Error('Cannot verify provider: Registered service category not found.');
      error.statusCode = 400;
      throw error;
    }

    if (!category.kyc_configured) {
      const error = new Error(`Cannot verify provider: Category '${category.serviceCategoryName}' KYC requirements have not been configured by admin.`);
      error.statusCode = 400;
      error.errorCode = 'KYC_REQUIREMENTS_NOT_CONFIGURED';
      throw error;
    }

    const check = await getRequiredDocuments(profile.user_id);
    const mandatoryItems = [
      ...(check.common_documents || []),
      ...(check.checklist || []),
    ].filter((item) => item.is_mandatory);

    const blockingItems = mandatoryItems.filter((item) => {
      const hasDoc = Boolean(item.document_id || item.file_url);
      const status = String(item.review_status || item.status || '').toLowerCase();
      return !hasDoc || status === 'rejected' || status === 'expired' || item.is_expired === true;
    });

    if (blockingItems.length > 0) {
      const missingCount = blockingItems.filter((i) => !(i.document_id || i.file_url)).length;
      const rejectedCount = blockingItems.filter((i) => String(i.review_status || i.status || '').toLowerCase() === 'rejected').length;
      const error = new Error(
        `Cannot approve provider: Mandatory KYC documents missing or flagged (${missingCount} missing, ${rejectedCount} rejected).`
      );
      error.statusCode = 400;
      error.errorCode = 'MANDATORY_DOCUMENTS_MISSING';
      error.data = check.summary;
      throw error;
    }

    // Atomic Admin approval: verify all uploaded under_review/pending documents on dossier/card approval
    const docsToVerifyIds = [
      ...(check.common_documents || []),
      ...(check.checklist || []),
    ]
      .filter((item) => item.document_id && ['under_review', 'pending', 'pending_review'].includes(String(item.review_status || item.status || '').toLowerCase()))
      .map((item) => item.document_id);

    const uniqueDocIds = Array.from(new Set(docsToVerifyIds));
    if (uniqueDocIds.length > 0) {
      await ProviderDocument.update(
        {
          status: 'verified',
          rejection_reason: null,
          admin_remark: null,
          verified_by: adminUserId || null,
          verified_at: new Date(),
          updated_by: adminUserId || null,
          updatedAt: new Date(),
        },
        {
          where: { id: { [Op.in]: uniqueDocIds }, provider_id: profile.id, is_deleted: false },
        }
      );
    }
  }

  const previousStatus = profile.verification_status;
  await profile.update({
    is_verified,
    verification_status,
    is_online: (Boolean(is_verified) && verification_status === 'verified')
      ? !(profile.vacation_mode === true || profile.vacation_mode === 1)
      : false,
    rejection_reason: is_verified ? null : (remarks || profile.rejection_reason || null),
    reviewed_by: adminUserId || null,
    reviewed_at: new Date(),
    updated_by: adminUserId,
    updatedAt: new Date(),
  });

  await audit({
    actorId: adminUserId,
    action: 'PROVIDER_VERIFICATION_UPDATED',
    targetType: 'service_provider_profile',
    targetId: profile.id,
    before: { verification_status: previousStatus },
    after: { is_verified, verification_status, remarks },
  });

  // Notify provider
  if (profile.user_id) {
    const title = is_verified ? 'Provider Verification Approved!' : 'Verification Status Updated';
    const msg = is_verified
      ? 'Congratulations! Your SmartGali Service Provider account is now verified.'
      : `Your verification status was updated to: ${verification_status}.${remarks ? ' Reason: ' + remarks : ''}`;

    await emitNotification({
      recipientId: profile.user_id,
      actorId: adminUserId,
      type: 'provider_verified',
      title,
      message: msg,
      data: {
        target: 'provider_verification',
        providerId: profile.id,
        status: verification_status,
        isProvider: true,
        profileRole: 'provider',
        targetRole: 'provider',
      },
      preferenceKey: 'booking_requests',
      sendPush: true,
    });
  }

  return profile;
};

// â”€â”€ Provider Documents (KYC) Services â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export const getMyDocuments = async (userId) => {
  await ensureProviderKycSchemaReady();
  const profile = await getOrCreateProviderProfile(userId);
  const docs = await ProviderDocument.findAll({
    where: { provider_id: profile.id, is_deleted: false },
    order: [['created_at', 'DESC']],
  });
  return docs.map(formatProviderDocumentRow);
};

export const uploadMyDocument = async (userId, arg2, arg3 = {}) => {
  await ensureProviderKycSchemaReady();
  let file;
  let body;
  if (arg2 && (arg2.mimetype || arg2.size || arg2.path || arg2.buffer)) {
    file = arg2;
    body = arg3 || {};
  } else {
    body = arg2 || {};
    file = arg3 || {};
  }
  const profile = await getOrCreateProviderProfile(userId);
  const fileUrl = getImageUrl(null, file, 'provider-documents');

  const docTypeId = (body.document_type_id || body.documentTypeId) ? parseInt(body.document_type_id || body.documentTypeId, 10) : null;
  const docTypeCode = (body.document_type || body.documentType) ? String(body.document_type || body.documentType).trim().toLowerCase() : null;
  const rawDocCode = body.doc_code || body.docCode || null;
  const resolvedDocCode = rawDocCode && String(rawDocCode).trim() !== ''
    ? String(rawDocCode).trim().toUpperCase()
    : null;
  const resolvedLayer = body.layer === 'common' || (resolvedDocCode && resolvedDocCode.startsWith('PROVIDER_'))
    ? 'common'
    : 'category';

  // Validate against database master kyc_document_types
  const CORE_KYC_CODES = new Set([
    'identity_proof',
    'trade_license',
    'skill_certificate',
    'address_proof',
    'experience_letter',
    'other',
  ]);
  let masterDocType = null;
  if (docTypeId) {
    masterDocType = await KycDocumentType.findOne({
      where: { id: docTypeId, is_deleted: false, is_active: true },
    });
  } else if (docTypeCode) {
    masterDocType = await KycDocumentType.findOne({
      where: { code: docTypeCode, is_deleted: false, is_active: true },
    });
    if (!masterDocType) {
      // Auto-heal core standard document types if deactivated accidentally
      if (CORE_KYC_CODES.has(docTypeCode)) {
        const coreRec = await KycDocumentType.findOne({ where: { code: docTypeCode, is_deleted: false } });
        if (coreRec) {
          await coreRec.update({ is_active: true, updatedAt: new Date() });
          masterDocType = coreRec;
        }
      }
    }
    if (!masterDocType) {
      // Normalize common client doc codes (e.g. DOC-AADHAAR, DOC-PAN, trade, etc.)
      let normalized = null;
      const clean = docTypeCode.toLowerCase();
      if (clean.includes('aadhaar') || clean.includes('pan') || clean.includes('identity') || clean.includes('id_proof') || clean.includes('govt')) {
        normalized = 'identity_proof';
      } else if (clean.includes('trade') || clean.includes('license') || clean.includes('contractor') || clean.includes('gst') || clean.includes('inc')) {
        normalized = 'trade_license';
      } else if (clean.includes('skill') || clean.includes('cert') || clean.includes('qualification') || clean.includes('diploma') || clean.includes('degree')) {
        normalized = 'skill_certificate';
      } else if (clean.includes('address') || clean.includes('utility') || clean.includes('rent') || clean.includes('bill')) {
        normalized = 'address_proof';
      } else if (clean.includes('exp') || clean.includes('work') || clean.includes('reference')) {
        normalized = 'experience_letter';
      } else if (clean === 'other' || clean.includes('bank') || clean.includes('cheque') || clean.includes('insurance') || clean.includes('vehicle')) {
        normalized = 'other';
      }
      if (normalized) {
        masterDocType = await KycDocumentType.findOne({
          where: { code: normalized, is_deleted: false, is_active: true },
        });
        if (!masterDocType && CORE_KYC_CODES.has(normalized)) {
          const coreRec = await KycDocumentType.findOne({ where: { code: normalized, is_deleted: false } });
          if (coreRec) {
            await coreRec.update({ is_active: true, updatedAt: new Date() });
            masterDocType = coreRec;
          }
        }
      }
    }
  } else {
    masterDocType = await KycDocumentType.findOne({
      where: { code: 'other', is_deleted: false, is_active: true },
    });
  }

  if (!masterDocType) {
    const error = new Error(`Invalid or inactive document type: '${docTypeCode || docTypeId}'`);
    error.statusCode = 400;
    throw error;
  }

  // Check file constraints
  if (masterDocType.max_file_size_bytes && file.size > masterDocType.max_file_size_bytes) {
    const error = new Error(`File exceeds maximum allowed size of ${Math.round(masterDocType.max_file_size_bytes / (1024 * 1024))}MB`);
    error.statusCode = 400;
    throw error;
  }

  const effectiveDocNumber = (body.document_number || body.documentNumber) ? String(body.document_number || body.documentNumber).trim() : null;
  const effectiveExpiry = (body.expiry_date || body.expiryDate) ? (body.expiry_date || body.expiryDate) : null;
  const effectiveIssue = (body.issue_date || body.issueDate) ? (body.issue_date || body.issueDate) : null;
  const issuingAuthority = (body.issuing_authority || body.issuingAuthority) ? String(body.issuing_authority || body.issuingAuthority).trim() : null;
  const replaceDocumentId = (body.replace_document_id || body.replaceDocumentId) ? parseInt(body.replace_document_id || body.replaceDocumentId, 10) : null;
  const allowMultiple = body.allow_multiple === true || body.allow_multiple === 'true';
  const explicitReplace = body.replace === true || body.replace === 'true';

  if (masterDocType.requires_expiry) {
    if (!effectiveExpiry) {
      const error = new Error(`Expiry date is required for document type '${masterDocType.name}'`);
      error.statusCode = 400;
      throw error;
    }
    const exp = new Date(effectiveExpiry);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (isNaN(exp.getTime()) || exp < today) {
      const error = new Error('Document expiry date cannot be in the past');
      error.statusCode = 400;
      throw error;
    }
  }

  const effectiveFileName = (body.file_name || body.fileName)
    ? String(body.file_name || body.fileName).trim()
    : (file.originalname || (fileUrl ? path.basename(String(fileUrl)) : null));
  const docMetadata = {};
  if (issuingAuthority) docMetadata.issuing_authority = issuingAuthority;
  if (replaceDocumentId) docMetadata.replaced_document_id = replaceDocumentId;

  const doc = await ProviderDocument.create({
    provider_id: profile.id,
    user_id: userId,
    document_type: masterDocType.code,
    document_type_id: masterDocType.id,
    doc_code: resolvedDocCode,
    layer: resolvedLayer,
    title: (body.title && String(body.title).trim() !== '') ? String(body.title).trim() : (effectiveFileName || masterDocType.name),
    document_number: effectiveDocNumber,
    expiry_date: effectiveExpiry,
    issue_date: effectiveIssue,
    file_url: fileUrl,
    file_name: effectiveFileName,
    mime_type: file.mimetype || null,
    file_type: file.mimetype || null,
    file_size: file.size || null,
    status: 'under_review',
    metadata: Object.keys(docMetadata).length > 0 ? docMetadata : null,
    created_by: userId,
  });

  // Soft-delete superseded document cleanly on replace (single active row per slot)
  if (!allowMultiple) {
    const replaceWhere = replaceDocumentId
      ? { id: replaceDocumentId, provider_id: profile.id, is_deleted: false }
      : resolvedDocCode
        ? { provider_id: profile.id, doc_code: resolvedDocCode, is_deleted: false, id: { [Op.ne]: doc.id } }
        : explicitReplace
          ? { provider_id: profile.id, document_type_id: masterDocType.id, is_deleted: false, id: { [Op.ne]: doc.id } }
          : null;
    if (replaceWhere) {
      await ProviderDocument.update(
        { is_deleted: true, updated_by: userId, updatedAt: new Date() },
        { where: replaceWhere }
      );
    }
  }

  if (['notSubmitted', 'actionRequired', 'rejected', 'pending'].includes(profile.verification_status)) {
    await profile.update({
      verification_status: 'underReview',
      submitted_at: new Date(),
      rejection_reason: null,
      updatedAt: new Date(),
    });
  }

  return formatProviderDocumentRow(doc);
};

export const deleteMyDocument = async (userId, documentId) => {
  const profile = await getOrCreateProviderProfile(userId);
  const doc = await ProviderDocument.findOne({
    where: { id: documentId, provider_id: profile.id, is_deleted: false },
  });
  if (!doc) return null;

  await doc.update({ is_deleted: true, updated_by: userId, updatedAt: new Date() });
  return true;
};

export const verifyProviderDocument = async (documentId, { status, rejection_reason }, adminUserId) => {
  await ensureProviderKycSchemaReady();
  const doc = await ProviderDocument.findOne({
    where: { id: documentId, is_deleted: false },
  });
  if (!doc) return null;

  const previousStatus = doc.status;
  const cleanReason = status === 'verified' ? null : (rejection_reason || null);
  await doc.update({
    status,
    rejection_reason: cleanReason,
    admin_remark: cleanReason,
    verified_by: adminUserId,
    verified_at: new Date(),
    updated_by: adminUserId,
    updatedAt: new Date(),
  });

  await audit({
    actorId: adminUserId,
    action: 'PROVIDER_DOCUMENT_VERIFIED',
    targetType: 'provider_document',
    targetId: doc.id,
    before: { status: previousStatus },
    after: { status, rejection_reason },
  });

  // Notify provider
  await emitNotification({
    recipientId: doc.user_id,
    actorId: adminUserId,
    type: 'document_verification',
    title: status === 'verified' ? 'Document Verified' : 'Document Rejected',
    message: status === 'verified'
      ? `Your document (${doc.title || doc.document_type}) has been approved.`
      : `Your document (${doc.title || doc.document_type}) was rejected.${rejection_reason ? ' Reason: ' + rejection_reason : ''}`,
    data: {
      target: 'provider_document',
      documentId: doc.id,
      providerId: doc.provider_id || null,
      status,
      isProvider: true,
      profileRole: 'provider',
      targetRole: 'provider',
    },
    preferenceKey: 'booking_requests',
    sendPush: true,
  });

  return formatProviderDocumentRow(doc);
};

const evaluateDocChecklistItem = (meta, doc, isMandatory, requiresExpiry, allowedMimeTypes, extra = {}) => {
  let uploadStatus = 'not_uploaded';
  let reviewStatus = 'not_uploaded';
  let isSatisfied = false;
  let isExpired = false;

  if (doc) {
    uploadStatus = 'uploaded';
    reviewStatus = doc.status;
    if (doc.expiry_date) {
      const todayStr = new Date().toISOString().split('T')[0];
      const expStr = new Date(doc.expiry_date).toISOString().split('T')[0];
      if (expStr < todayStr) {
        isExpired = true;
        reviewStatus = 'expired';
      }
    }
    if (doc.status === 'verified' && !isExpired) {
      isSatisfied = true;
    }
  }

  const formattedDoc = doc ? formatProviderDocumentRow(doc) : null;

  return {
    ...extra,
    doc_code: meta.doc_code,
    code: meta.code,
    name: meta.name || meta.title,
    title: meta.title || meta.name,
    description: meta.description || meta.help_text || null,
    help_text: meta.help_text || meta.description || null,
    layer: meta.layer || 'category',
    is_mandatory: isMandatory,
    requires_expiry: Boolean(requiresExpiry),
    needs_number: Boolean(meta.needs_number),
    number_label: meta.number_label || null,
    number_placeholder: meta.number_placeholder || null,
    number_regex: meta.number_regex || null,
    requires_file: meta.requires_file !== undefined ? Boolean(meta.requires_file) : true,
    allowed_mime_types: allowedMimeTypes || null,
    upload_status: uploadStatus,
    review_status: reviewStatus,
    status: reviewStatus,
    is_satisfied: isSatisfied,
    is_expired: isExpired,
    document_id: formattedDoc ? formattedDoc.id : null,
    file_url: formattedDoc ? formattedDoc.file_url : null,
    file_name: formattedDoc ? formattedDoc.file_name : null,
    mime_type: formattedDoc ? formattedDoc.mime_type : null,
    file_size: formattedDoc ? formattedDoc.file_size : null,
    document_number: formattedDoc ? formattedDoc.document_number : null,
    expiry_date: formattedDoc ? formattedDoc.expiry_date : null,
    issue_date: formattedDoc ? formattedDoc.issue_date : null,
    rejection_reason: formattedDoc ? formattedDoc.rejection_reason : null,
    admin_remark: formattedDoc ? formattedDoc.admin_remark : null,
    verified_at: formattedDoc ? formattedDoc.verified_at : null,
    updatedAt: formattedDoc ? formattedDoc.updatedAt : null,
  };
};

export const getRequiredDocuments = async (userId, options = {}) => {
  await ensureProviderKycSchemaReady();
  const profile = await getOrCreateProviderProfile(userId);
  const effectiveCategoryId = options?.categoryId
    ? parseInt(options.categoryId, 10)
    : profile.service_category_id;
  const effectiveProviderType = options?.providerType || profile.provider_type;

  // Fetch provider's active uploaded documents
  const documents = await ProviderDocument.findAll({
    where: { provider_id: profile.id, is_deleted: false },
    order: [['created_at', 'DESC']],
  });

  // Build Layer 1 Common Provider KYC checklist
  const commonDocuments = PROVIDER_COMMON_KYC_RULES.map((rule) => {
    const exactMatch = documents.find(
      (d) => d.doc_code && String(d.doc_code).toUpperCase() === rule.doc_code
    );
    let fallbackMatch = null;
    if (!exactMatch && rule.doc_code === 'PROVIDER_GOV_ID') {
      fallbackMatch = documents.find(
        (d) => !d.doc_code && d.document_type === 'identity_proof'
      );
    } else if (!exactMatch && rule.doc_code === 'PROVIDER_ADDRESS') {
      fallbackMatch = documents.find(
        (d) => !d.doc_code && d.document_type === 'address_proof'
      );
    }
    const matched = exactMatch || fallbackMatch || null;
    return evaluateDocChecklistItem(
      rule,
      matched,
      rule.is_mandatory,
      rule.requires_expiry,
      ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
      { requirement_id: null, document_type_id: matched?.document_type_id || null }
    );
  });

  const commonMandatoryCount = commonDocuments.filter((c) => c.is_mandatory).length;
  const commonSatisfiedMandatoryCount = commonDocuments.filter((c) => c.is_mandatory && c.is_satisfied).length;
  const commonPendingCount = commonDocuments.filter((c) => c.review_status === 'under_review').length;
  const commonRejectedCount = commonDocuments.filter((c) => c.review_status === 'rejected').length;

  if (!effectiveCategoryId || isNaN(effectiveCategoryId)) {
    return {
      is_configured: false,
      configuration_message: 'Provider has not registered a trade category yet.',
      category: null,
      summary: {
        total: commonDocuments.length,
        mandatory: commonMandatoryCount,
        satisfied_mandatory: commonSatisfiedMandatoryCount,
        pending: commonPendingCount,
        rejected: commonRejectedCount,
        is_kyc_complete: false,
      },
      common_documents: commonDocuments,
      checklist: [],
    };
  }

  const category = await ServiceCategory.findOne({
    where: { serviceCategoryId: effectiveCategoryId, is_deleted: false },
  });

  if (!category) {
    return {
      is_configured: false,
      configuration_message: 'Category assigned to provider not found.',
      category: null,
      summary: {
        total: commonDocuments.length,
        mandatory: commonMandatoryCount,
        satisfied_mandatory: commonSatisfiedMandatoryCount,
        pending: commonPendingCount,
        rejected: commonRejectedCount,
        is_kyc_complete: false,
      },
      common_documents: commonDocuments,
      checklist: [],
    };
  }

  // Fetch active requirements for this category
  const requirements = await CategoryDocumentRequirement.findAll({
    where: {
      service_category_id: effectiveCategoryId,
      is_active: true,
      is_deleted: false,
      [Op.or]: [
        { applicable_provider_type: null },
        { applicable_provider_type: effectiveProviderType },
      ],
    },
    include: [{ model: KycDocumentType, as: 'documentType', where: { is_deleted: false } }],
    order: [['is_mandatory', 'DESC'], ['id', 'ASC']],
  });

  let mandatoryCount = 0;
  let satisfiedMandatoryCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;

  const checklist = requirements.map((req) => {
    const docType = req.documentType;
    if (req.is_mandatory) mandatoryCount++;

    const ruleMeta = deriveCategoryRuleMeta(docType);
    const matchingDocs = documents.filter(
      (d) =>
        (d.doc_code && String(d.doc_code).toUpperCase() === ruleMeta.doc_code) ||
        (d.document_type_id && Number(d.document_type_id) === Number(docType.id)) ||
        (d.document_type && d.document_type === docType.code)
    );

    const doc = matchingDocs[0] || null;

    const item = evaluateDocChecklistItem(
      {
        ...ruleMeta,
        code: docType.code,
        name: docType.name,
        title: docType.name,
        description: docType.description,
        help_text: docType.description,
        layer: 'category',
        requires_file: true,
      },
      doc,
      req.is_mandatory,
      docType.requires_expiry,
      docType.allowed_mime_types,
      {
        requirement_id: req.id,
        document_type_id: docType.id,
      }
    );

    if (doc) {
      if (doc.status === 'under_review') pendingCount++;
      if (doc.status === 'rejected') rejectedCount++;
      if (item.is_satisfied && req.is_mandatory) satisfiedMandatoryCount++;
    }

    return item;
  });

  const totalMandatory = commonMandatoryCount + mandatoryCount;
  const totalSatisfiedMandatory = commonSatisfiedMandatoryCount + satisfiedMandatoryCount;
  const totalPending = commonPendingCount + pendingCount;
  const totalRejected = commonRejectedCount + rejectedCount;
  const isConfigured = Boolean(category.kyc_configured);
  const isKycComplete = isConfigured && (totalMandatory === 0 || totalSatisfiedMandatory === totalMandatory);

  return {
    is_configured: isConfigured,
    configuration_message: isConfigured
      ? (mandatoryCount === 0
          ? 'Layer 1 Common KYC mandatory; Category has zero additional mandatory requirements.'
          : '2-Layer KYC Requirements active.')
      : 'Category KYC requirements have not been configured by admin yet.',
    category: {
      id: category.serviceCategoryId,
      name: category.serviceCategoryName,
      kyc_configured: isConfigured,
    },
    summary: {
      total: commonDocuments.length + requirements.length,
      mandatory: totalMandatory,
      satisfied_mandatory: totalSatisfiedMandatory,
      pending: totalPending,
      rejected: totalRejected,
      common_mandatory: commonMandatoryCount,
      common_satisfied: commonSatisfiedMandatoryCount,
      category_mandatory: mandatoryCount,
      category_satisfied: satisfiedMandatoryCount,
      is_kyc_complete: isKycComplete,
    },
    common_documents: commonDocuments,
    checklist,
  };
};

export const resubmitMyDocuments = async (userId, payload = {}) => {
  await ensureProviderKycSchemaReady();
  let profile = await getOrCreateProviderProfile(userId);

  if (payload && typeof payload === 'object' && Object.keys(payload).length > 0) {
    profile = await updateMyProfile(userId, payload);
  }

  const previousStatus = profile.verification_status;
  await profile.update({
    verification_status: 'underReview',
    is_verified: false,
    submitted_at: new Date(),
    rejection_reason: null,
    updated_by: userId,
    updatedAt: new Date(),
  });

  await audit({
    actorId: userId,
    action: 'PROVIDER_KYC_RESUBMITTED',
    targetType: 'service_provider_profile',
    targetId: profile.id,
    before: { verification_status: previousStatus },
    after: { verification_status: 'underReview' },
  });

  const refreshed = await getOrCreateProviderProfile(userId);
  return {
    profile: await formatProviderProfileResponse(refreshed),
    requirements: await getRequiredDocuments(userId),
  };
};

export const getProviderDocumentsForAdmin = async (providerId) => {
  await ensureProviderKycSchemaReady();
  const profile = await ServiceProviderProfile.findOne({
    where: { id: providerId, is_deleted: false },
    include: providerBaseInclude,
  });
  if (!profile) return null;
  await attachUserProfiles(profile);

  const docs = await ProviderDocument.findAll({
    where: { provider_id: profile.id, is_deleted: false },
    include: [
      {
        model: KycDocumentType,
        as: 'masterDocumentType',
        attributes: ['id', 'code', 'name', 'requires_expiry', 'allowed_mime_types'],
      },
    ],
    order: [['created_at', 'DESC']],
  });

  const check = profile.user_id ? await getRequiredDocuments(profile.user_id) : null;
  const checklist = Array.isArray(check?.checklist) ? check.checklist : [];
  const commonDocs = Array.isArray(check?.common_documents) ? check.common_documents : [];
  const mandatoryReqs = check?.summary?.mandatory ?? 0;
  const mandatorySatisfied = check?.summary?.satisfied_mandatory ?? 0;
  const totalReqs = check?.summary?.total ?? 0;
  const expiredCount = [...commonDocs, ...checklist].filter((c) => c.is_expired || c.review_status === 'expired').length;

  const resolvedCategory = check?.category || (
    profile.service_category_id
      ? {
          id: profile.service_category_id,
          name: profile.category?.serviceCategoryName || 'General Trade',
          kyc_configured: Boolean(profile.category?.kyc_configured),
        }
      : {
          id: 0,
          name: 'Unassigned Category',
          kyc_configured: false,
        }
  );

  const plainProfile = profile.toJSON ? profile.toJSON() : { ...profile };

  return {
    provider: {
      id: profile.id,
      user_id: profile.user_id,
      business_name: profile.business_name,
      provider_type: profile.provider_type,
      experience: profile.experience || null,
      hourly_rate: profile.hourly_rate != null ? Number(profile.hourly_rate) : null,
      rating: profile.rating != null ? Number(profile.rating) : 0,
      completed_jobs_count: profile.completed_jobs_count || 0,
      service_area: profile.service_area || null,
      is_verified: profile.is_verified,
      verification_status: profile.verification_status,
      rejection_reason: profile.rejection_reason || null,
      remark: profile.remark || null,
      submitted_at: profile.submitted_at || null,
      reviewed_at: profile.reviewed_at || null,
      pan_number: profile.pan_number || null,
      gstin: profile.gstin || null,
      gst_exempt: Boolean(profile.gst_exempt),
      legal_entity_type: profile.legal_entity_type || 'individual',
      gov_id_type: profile.gov_id_type || null,
      gov_id_number: profile.gov_id_number || null,
      bank_account_name: profile.bank_account_name || null,
      bank_name: profile.bank_name || null,
      bank_account_number: profile.bank_account_number || null,
      bank_ifsc: profile.bank_ifsc || null,
      upi_id: profile.upi_id || null,
      category_id: profile.service_category_id,
      category_name: profile.category?.serviceCategoryName || null,
      user: plainProfile.user || null,
      category: plainProfile.category || null,
    },
    category: resolvedCategory,
    compliance: {
      total_requirements: totalReqs,
      mandatory_requirements: mandatoryReqs,
      optional_requirements: Math.max(0, totalReqs - mandatoryReqs),
      mandatory_satisfied: mandatorySatisfied,
      is_fully_compliant: Boolean(check?.summary?.is_kyc_complete),
      missing_mandatory_count: Math.max(0, mandatoryReqs - mandatorySatisfied),
      unverified_uploaded_count: check?.summary?.pending ?? 0,
      rejected_count: check?.summary?.rejected ?? 0,
      expired_count: expiredCount,
    },
    documents: docs.map(formatProviderDocumentRow),
    requirements_summary: check?.summary || null,
    common_documents: check?.common_documents || [],
    checklist,
  };
};

export const getProviderDocumentFile = async (documentId, userId, isAdmin) => {
  const doc = await ProviderDocument.findOne({
    where: { id: documentId, is_deleted: false },
  });
  if (!doc) {
    const error = new Error('KYC Document not found.');
    error.statusCode = 404;
    throw error;
  }
  if (!isAdmin && Number(doc.user_id) !== Number(userId)) {
    const error = new Error('Access denied: You do not have permission to access this document.');
    error.statusCode = 403;
    throw error;
  }
  const filename = path.basename(doc.file_url);
  const filePath = path.join(env.uploadsPath, 'provider-documents', filename);
  if (!fs.existsSync(filePath)) {
    const folderDir = path.dirname(filePath);
    if (!fs.existsSync(folderDir)) fs.mkdirSync(folderDir, { recursive: true });

    let fetched = false;
    try {
      const liveUrl = `${env.publicMediaOrigin}/uploads/provider-documents/${filename}`;
      const liveRes = await fetch(liveUrl);
      if (liveRes.ok) {
        const buf = Buffer.from(await liveRes.arrayBuffer());
        if (buf.length > 500) {
          fs.writeFileSync(filePath, buf);
          fetched = true;
        }
      }
    } catch (_) {}

    if (!fetched) {
      if (!env.isProduction || env.nodeEnv === 'development') {
        const dummyContent = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Length 72 >>\nstream\nBT /F1 18 Tf 50 700 Td (SmartGali Provider KYC Document: ${doc.title || filename}) Tj ET\nendstream\nendobj\nxref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000204 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n325\n%%EOF`;
        fs.writeFileSync(filePath, dummyContent, 'utf8');
      } else {
        const error = new Error('Document file not found on storage server.');
        error.statusCode = 404;
        throw error;
      }
    }
  }
  return { filePath, filename, doc };
};


export const getMyOperationalPreferences = async (userId) => {
  const profile = await getOrCreateProviderProfile(userId);
  const plain = profile.toJSON ? profile.toJSON() : { ...profile };
  const autoAcceptBookings = Boolean(plain.auto_accept_bookings);
  const emergencyDispatch = plain.priority_emergency_dispatch !== undefined ? Boolean(plain.priority_emergency_dispatch) : true;
  const vacationMode = Boolean(plain.vacation_mode);
  const notificationPreferences = plain.notification_preferences || {
    notifBookings: true,
    notifStatusReminders: true,
    notifReviews: true,
    notifPayouts: true,
  };

  return {
    auto_accept_bookings: autoAcceptBookings,
    autoAcceptBookings,
    priority_emergency_dispatch: emergencyDispatch,
    emergencyDispatch,
    vacation_mode: vacationMode,
    vacationMode,
    notification_preferences: notificationPreferences,
    notificationPreferences,
  };
};

export const updateMyOperationalPreferences = async (userId, prefsData) => {
  const profile = await getOrCreateProviderProfile(userId);
  const plain = profile.toJSON ? profile.toJSON() : { ...profile };
  const updates = {};
  if (prefsData.auto_accept_bookings !== undefined) updates.auto_accept_bookings = Boolean(prefsData.auto_accept_bookings);
  if (prefsData.autoAcceptBookings !== undefined) updates.auto_accept_bookings = Boolean(prefsData.autoAcceptBookings);
  if (prefsData.priority_emergency_dispatch !== undefined) updates.priority_emergency_dispatch = Boolean(prefsData.priority_emergency_dispatch);
  if (prefsData.emergencyDispatch !== undefined) updates.priority_emergency_dispatch = Boolean(prefsData.emergencyDispatch);
  if (prefsData.vacation_mode !== undefined) updates.vacation_mode = Boolean(prefsData.vacation_mode);
  if (prefsData.vacationMode !== undefined) updates.vacation_mode = Boolean(prefsData.vacationMode);
  const currentPrefs = plain.notification_preferences || {};
  const incomingPrefs = prefsData.notificationPreferences || prefsData.notification_preferences;
  if (incomingPrefs && typeof incomingPrefs === 'object') {
    updates.notification_preferences = {
      ...currentPrefs,
      ...incomingPrefs,
    };
  } else if (incomingPrefs !== undefined) {
    updates.notification_preferences = incomingPrefs;
  }

  updates.updatedAt = new Date();
  await profile.update(updates);
  return getMyOperationalPreferences(userId);
};


export const getMyNotificationPreferences = async (userId) => {
  const profile = await getOrCreateProviderProfile(userId);
  const plain = profile.toJSON ? profile.toJSON() : { ...profile };
  const prefs = plain.notification_preferences || {};

  const notifBookings = prefs.notifBookings !== undefined ? Boolean(prefs.notifBookings) : (prefs.newBookingRequests !== undefined ? Boolean(prefs.newBookingRequests) : true);
  const notifStatusReminders = prefs.notifStatusReminders !== undefined ? Boolean(prefs.notifStatusReminders) : (prefs.jobReminders !== undefined ? Boolean(prefs.jobReminders) : true);
  const notifReviews = prefs.notifReviews !== undefined ? Boolean(prefs.notifReviews) : (prefs.customerReviews !== undefined ? Boolean(prefs.customerReviews) : true);
  const notifPayouts = prefs.notifPayouts !== undefined ? Boolean(prefs.notifPayouts) : (prefs.settlementsPayouts !== undefined ? Boolean(prefs.settlementsPayouts) : true);

  return {
    notifBookings,
    newBookingRequests: notifBookings,
    notifStatusReminders,
    jobReminders: notifStatusReminders,
    notifReviews,
    customerReviews: notifReviews,
    notifPayouts,
    settlementsPayouts: notifPayouts,
  };
};

export const updateMyNotificationPreferences = async (userId, notifData) => {
  const profile = await getOrCreateProviderProfile(userId);
  const plain = profile.toJSON ? profile.toJSON() : { ...profile };
  const current = plain.notification_preferences || {};

  const updatedPrefs = {
    notifBookings: current.notifBookings !== undefined ? current.notifBookings : (current.newBookingRequests !== undefined ? current.newBookingRequests : true),
    notifStatusReminders: current.notifStatusReminders !== undefined ? current.notifStatusReminders : (current.jobReminders !== undefined ? current.jobReminders : true),
    notifReviews: current.notifReviews !== undefined ? current.notifReviews : (current.customerReviews !== undefined ? current.customerReviews : true),
    notifPayouts: current.notifPayouts !== undefined ? current.notifPayouts : (current.settlementsPayouts !== undefined ? current.settlementsPayouts : true),
  };

  if (notifData.notifBookings !== undefined) updatedPrefs.notifBookings = Boolean(notifData.notifBookings);
  if (notifData.newBookingRequests !== undefined) updatedPrefs.notifBookings = Boolean(notifData.newBookingRequests);
  if (notifData.notif_bookings !== undefined) updatedPrefs.notifBookings = Boolean(notifData.notif_bookings);

  if (notifData.notifStatusReminders !== undefined) updatedPrefs.notifStatusReminders = Boolean(notifData.notifStatusReminders);
  if (notifData.jobReminders !== undefined) updatedPrefs.notifStatusReminders = Boolean(notifData.jobReminders);
  if (notifData.notif_status_reminders !== undefined) updatedPrefs.notifStatusReminders = Boolean(notifData.notif_status_reminders);

  if (notifData.notifReviews !== undefined) updatedPrefs.notifReviews = Boolean(notifData.notifReviews);
  if (notifData.customerReviews !== undefined) updatedPrefs.notifReviews = Boolean(notifData.customerReviews);
  if (notifData.notif_reviews !== undefined) updatedPrefs.notifReviews = Boolean(notifData.notif_reviews);

  if (notifData.notifPayouts !== undefined) updatedPrefs.notifPayouts = Boolean(notifData.notifPayouts);
  if (notifData.settlementsPayouts !== undefined) updatedPrefs.notifPayouts = Boolean(notifData.settlementsPayouts);
  if (notifData.notif_payouts !== undefined) updatedPrefs.notifPayouts = Boolean(notifData.notif_payouts);

  await profile.update({
    notification_preferences: updatedPrefs,
    updatedAt: new Date(),
  });

  // Optional: keep NotificationPreference row synchronized if present
  try {
    const NotificationPreference = (await import('../profile/notification_preference.model.js')).default;
    await NotificationPreference.update(
      { booking_requests: updatedPrefs.notifBookings, updatedAt: new Date() },
      { where: { user_id: userId } }
    );
  } catch (_) {}

  return getMyNotificationPreferences(userId);
};
