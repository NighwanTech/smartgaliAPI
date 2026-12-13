import crypto from 'crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { successResponse, errorResponse } from '../../utils/response.js';
import { normalizeAppRole, isGlobalAdminUser } from '../../middleware/auth.middleware.js';
import User from '../user/user.model.js';
import RefreshToken from '../auth/refresh_token.model.js';
import env from '../../config/env.js';
import { sendOtpEmail } from '../../utils/emailService.js';
import { parseDbTimestampMs } from '../../utils/date.util.js';
import sequelize from '../../config/db.js';
import UserProfile from './userProfile.model.js';
import BusinessProfile from '../business_profile/business_profile.model.js';
import ServiceProviderProfile from '../service_provider_profile/service_provider_profile.model.js';
import ServiceCategory from '../service_category/service_category.model.js';
import SocietyProfile from '../society_profile/society_profile.model.js';
import SocietyMember from '../society_member/society_member.model.js';
import { uploadImage, getImageUrl } from '../../utils/fileUpload.js';


// ═══════════════════════════════════════════════════════════════
// HYBRID OTP LOGIN FLOW  (Phone OR Email → OTP via Email only)
// ═══════════════════════════════════════════════════════════════

/**
 * Detects whether a given identifier string is an email or a phone number.
 * @param {string} identifier
 * @returns {'email' | 'phone'}
 */
const detectIdentifierType = (identifier) => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(identifier) ? 'email' : 'phone';
};

const isUnavailableUser = (user) =>
  user.is_deleted || user.is_active === false || user.status !== 'active';

const saveOtpAndDispatchEmail = async (user, email, otp, updates) => {
  const previousValues = Object.fromEntries(
    Object.keys(updates).map((key) => [key, user.get(key)])
  );

  await user.update(updates);

  try {
    await sendOtpEmail(email, otp, { purpose: 'login' });
  } catch (emailError) {
    try {
      await user.update(previousValues);
    } catch (rollbackError) {
      console.error(
        `[EMAIL OTP] Failed to restore OTP state (${rollbackError.name || 'Error'})`
      );
    }

    console.error(
      `[EMAIL OTP] Delivery failed (${emailError.code || emailError.name || 'Error'})`
    );
    const serviceError = new Error(
      'OTP email could not be sent. Please try again in a moment.'
    );
    serviceError.statusCode = 503;
    serviceError.cause = emailError;
    throw serviceError;
  }
};

/**
 * POST /api/v1/user-profile/send-otp
 *
 * Accepts:
 *   { identity: "9876543210" }   ← phone number (will look up associated email)
 *   { identity: "user@mail.com" } ← email directly
 *
 * Flow:
 *   1. Detect identity type (email / phone)
 *   2. Find or create user record
 *   3. If phone: fetch the user's email; return error if none is linked yet
 *   4. Generate 6-digit OTP, hash it, save it with 5-min expiry
 *   5. Dispatch OTP via Nodemailer to user's email — NO SMS cost
 */
export const sendOTP = async (req, res, next) => {
  try {
    const { phoneNumber, email } = req.body;

    if (!phoneNumber || !email || !phoneNumber.trim() || !email.trim()) {
      return errorResponse(res, 400, 'Both phone number and email are required.');
    }

    const cleanEmail = email.toLowerCase().trim();
    const cleanPhone = phoneNumber.trim();

    // ── Check if this phone is already registered to a DIFFERENT email ──
    const existingPhoneUser = await User.findOne({ where: { phone: cleanPhone } });
    if (existingPhoneUser && existingPhoneUser.email !== cleanEmail) {
      return errorResponse(
        res,
        409,
        'This phone number is already linked to a different account. Please use the email associated with this number, or use a different phone number.'
      );
    }

    // ── Find existing user by email, or create a new one ──
    let user;
    try {
      [user] = await User.findOrCreate({
        where: { email: cleanEmail },
        defaults: {
          email: cleanEmail,
          phone: cleanPhone,
          userRole: 'resident',
          userName: `user_${cleanEmail.split('@')[0]}`,
        },
      });
    } catch (dbError) {
      // Handle any remaining unique constraint race condition
      if (dbError.name === 'SequelizeUniqueConstraintError') {
        const field = dbError.errors?.[0]?.path || 'field';
        return errorResponse(res, 409, `This ${field} is already registered. Please try logging in instead.`);
      }
      throw dbError;
    }

    if (isUnavailableUser(user)) {
      return errorResponse(res, 403, 'This account is inactive or unavailable.');
    }

    // ── Check if User is Blocked from requesting OTP ──────────────
    const blockedUntilMs = parseDbTimestampMs(user.otpBlockedUntil);
    if (blockedUntilMs && blockedUntilMs > Date.now()) {
      const waitMins = Math.ceil((blockedUntilMs - Date.now()) / 60000);
      return errorResponse(res, 403, `Too many attempts. You are blocked for ${waitMins} more minutes.`);
    }

    // ── Reset counts if block has expired OR > 1 hour since last OTP ──
    let resendCount = user.otpResendCount || 0;
    let blockedUntil = user.otpBlockedUntil;
    const lastOtpSentMs = parseDbTimestampMs(user.otpSentAt);
    if (lastOtpSentMs) {
      const hoursSinceLastOtp = (Date.now() - lastOtpSentMs) / 3600000;
      if (hoursSinceLastOtp > 1) {
        resendCount = 0;
        blockedUntil = null;
      }
    }

    // ── Generate cryptographically random 6-digit OTP ─────────────
    const rawOtp = String(crypto.randomInt(100000, 1000000));

    // ── Hash OTP (bcrypt, saltRounds = 10) ───────────────────────
    const saltRounds = 10;
    const hashedOtp = await bcrypt.hash(rawOtp, saltRounds);
    const otpExpiry = new Date(Date.now() + 5 * 60 * 1000); // +5 minutes

    await saveOtpAndDispatchEmail(user, cleanEmail, rawOtp, {
      phone: cleanPhone,
      currentOtp: hashedOtp,
      otpExpiresAt: otpExpiry,
      otpSentAt: new Date(),
      otpResendCount: resendCount,       // persist the reset (or unchanged) count
      otpBlockedUntil: blockedUntil,     // persist the reset (or unchanged) block
    });

    return successResponse(res, 200, 'OTP dispatched to your registered email address.', {
      email: cleanEmail,
      channel: 'email',
      expiresAt: otpExpiry,
      ...(process.env.NODE_ENV === 'development' &&
        process.env.ALLOW_DEV_OTP_RESPONSE === 'true' && { devOtp: rawOtp, devEmail: cleanEmail }),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/user-profile/resend-otp
 * Flow:
 * 1. Find existing user
 * 2. Enterprise Rate Limiting: Prevent resend if < 30 seconds elapsed
 * 3. Generate, hash, and dispatch new OTP
 */
export const resendOTP = async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email || !email.trim()) {
      return errorResponse(res, 400, 'Email is required to resend OTP.');
    }

    const cleanEmail = email.toLowerCase().trim();
    const user = await User.findOne({ where: { email: cleanEmail } });

    if (!user) {
      return errorResponse(res, 404, 'User not found. Please request an initial OTP first.');
    }

    if (isUnavailableUser(user)) {
      return errorResponse(res, 403, 'This account is inactive or unavailable.');
    }

    // ── Check if User is Blocked ──────────────────────────────────
    const blockedUntilMs = parseDbTimestampMs(user.otpBlockedUntil);
    if (blockedUntilMs && blockedUntilMs > Date.now()) {
      const waitMins = Math.ceil((blockedUntilMs - Date.now()) / 60000);
      return errorResponse(res, 403, `Too many attempts. You are blocked for ${waitMins} more minutes.`);
    }

    // ── Reset counts if > 1 hour since last OTP (persisted) ──────
    let resendCount = user.otpResendCount || 0;
    let blockedUntil = user.otpBlockedUntil;
    const lastOtpSentMs = parseDbTimestampMs(user.otpSentAt);
    if (lastOtpSentMs) {
      const hoursSinceLastOtp = (Date.now() - lastOtpSentMs) / 3600000;
      if (hoursSinceLastOtp > 1) {
        resendCount = 0;
        blockedUntil = null;
      }
    }

    // ── 30-second cooldown check ───────────────────────────────────
    if (lastOtpSentMs) {
      const secondsSinceLastOtp = (Date.now() - lastOtpSentMs) / 1000;
      if (secondsSinceLastOtp < 30) {
        const waitSeconds = Math.ceil(30 - secondsSinceLastOtp);
        return errorResponse(res, 429, `Please wait ${waitSeconds} more seconds before requesting a new OTP.`);
      }
    }

    // ── Max 3 Resends Per Hour: increment first, block on 4th ─────
    // (1st, 2nd, 3rd resend → success; 4th attempt → blocked for 1 hour)
    const newResendCount = resendCount + 1;
    if (newResendCount > 3) {
      const blockUntil = new Date(Date.now() + 60 * 60 * 1000); // Block for 1 hour
      await user.update({ otpBlockedUntil: blockUntil, otpResendCount: newResendCount });
      return errorResponse(res, 429, 'Maximum OTP resend limit reached (3/hr). Try again in 1 hour.');
    }

    // ── Generate & Hash New OTP ───────────────────────────────────
    const rawOtp = String(crypto.randomInt(100000, 1000000));
    const hashedOtp = await bcrypt.hash(rawOtp, 10);
    const otpExpiry = new Date(Date.now() + 5 * 60 * 1000);

    await saveOtpAndDispatchEmail(user, cleanEmail, rawOtp, {
      currentOtp: hashedOtp,
      otpExpiresAt: otpExpiry,
      otpSentAt: new Date(),
      otpResendCount: newResendCount,  // always save correct count to DB
      otpBlockedUntil: blockedUntil,
    });

    return successResponse(res, 200, 'A new OTP has been successfully dispatched to your email.', {
      email: cleanEmail,
      expiresAt: otpExpiry,
      ...(process.env.NODE_ENV === 'development' &&
        process.env.ALLOW_DEV_OTP_RESPONSE === 'true' && { devOtp: rawOtp }),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/user-profile/verify-otp
 *
 * Accepts:
 *   { identity: "9876543210" | "user@mail.com", otp: "123456" }
 *
 * Flow:
 *   1. Detect identity type, resolve correct user record
 *   2. Check OTP expiry window
 *   3. bcrypt.compare OTP against stored hash
 *   4. Mark user verified, nullify OTP fields, issue 30-day JWT
 */
export const verifyOTP = async (req, res, next) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return errorResponse(res, 400, 'Both email and otp are required.');
    }

    const cleanEmail = email.toLowerCase().trim();
    const user = await User.findOne({ where: { email: cleanEmail } });

    if (!user) {
      const err = new Error('User not found. Please request an OTP first.');
      err.statusCode = 404;
      return next(err);
    }

    if (isUnavailableUser(user)) {
      return errorResponse(res, 403, 'This account is inactive or unavailable.');
    }

    // ── Check expiry ──────────────────────────────────────────────
    const otpExpiresMs = parseDbTimestampMs(user.otpExpiresAt);
    if (!user.currentOtp || !otpExpiresMs || Date.now() > otpExpiresMs) {
      const err = new Error('OTP has expired. Please request a new OTP.');
      err.statusCode = 400;
      return next(err);
    }

    // ── Verify OTP (bcrypt compare) ───────────────────────────────
    const isMatch = await bcrypt.compare(otp, user.currentOtp);
    if (!isMatch) {
      const err = new Error('Invalid OTP. Please try again.');
      err.statusCode = 400;
      return next(err);
    }

    // ── OTP valid: update user record ─────────────────────────────
    await user.update({
      is_verified: true,
      currentOtp: null,
      otpExpiresAt: null,
    });

    // ── Generate JWT (30 days) ────────────────────────────────────
    const accessToken = jwt.sign(
      {
        id: user.userId,
        userId: user.userId,
        sub: String(user.userId),
        role: user.userRole || 'resident',
        email: user.email,
        phone: user.phone,
        type: 'access',
      },
      env.jwt.secret,
      { expiresIn: env.auth?.accessTtl || '30d' }
    );

    const rawRefreshToken = crypto.randomBytes(48).toString('base64url');
    try {
      const secret = env.auth?.refreshSecret || env.JWT_REFRESH_SECRET || env.jwt?.secret || 'secret';
      await RefreshToken.create({
        user_id: user.userId,
        token_hash: crypto.createHmac('sha256', secret).update(rawRefreshToken).digest('hex'),
        family_id: crypto.randomUUID(),
        expires_at: new Date(Date.now() + 90 * 86400 * 1000), // 90 days validity
        created_by_ip: req.ip || null,
        user_agent: req.headers['user-agent']?.slice(0, 255) || null,
      });
    } catch (_) {
      // Non-fatal if table unavailable
    }

    return successResponse(res, 200, 'OTP verified successfully. Login successful.', {
      accessToken,
      refreshToken: rawRefreshToken,
      tokenType: 'Bearer',
      expiresIn: env.auth?.accessTtl || '30d',
      refreshExpiresIn: '90d',
      user: {
        id: user.userId,
        userId: user.userId,
        email: user.email,
        phone: user.phone,
        role: user.userRole || 'resident',
      },
    });
  } catch (error) {
    next(error);
  }
};


/**
 * PUT /api/v1/user-profile/complete-setup
 * Universal Profile Setup Controller Engine
 */
export const completeProfileSetup = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { role, fullName, latitude, longitude, businessName, operatingHours, bannerUrl, serviceCategory, hourlyRate, availabilityDays } = req.body;
    const userId = req.user?.id || req.user?.userId;

    let normalizedRole = (role || '').toString().trim().toLowerCase();
    if (['business', 'business owner', 'business_owner', 'shopkeeper'].includes(normalizedRole)) {
      normalizedRole = 'shopkeeper';
    } else if (['provider', 'service provider', 'service_provider'].includes(normalizedRole)) {
      normalizedRole = 'provider';
    } else if (['resident', 'citizen', 'user'].includes(normalizedRole)) {
      normalizedRole = 'resident';
    } else if (['society_admin', 'society admin', 'admin'].includes(normalizedRole)) {
      normalizedRole = 'society_admin';
    }

    if (!normalizedRole || !['resident', 'shopkeeper', 'provider', 'society_admin'].includes(normalizedRole)) {
      await t.rollback();
      return errorResponse(res, 400, "Invalid or missing role.");
    }

    // Step 1: Core User Update (UserProfile) & Role Immutability Guard
    const existingUser = await User.findByPk(userId, {
      attributes: ['userId', 'userRole'],
      transaction: t,
    });
    if (!existingUser) {
      await t.rollback();
      return errorResponse(res, 404, 'User not found.');
    }

    let userProfile = await UserProfile.findOne({ where: { user_id: userId }, transaction: t });

    if (isGlobalAdminUser(existingUser) || normalizeAppRole(existingUser.userRole) === 'staff') {
      await t.rollback();
      return errorResponse(res, 403, 'Administrator/staff roles cannot be reassigned through onboarding setup.');
    }

    if (
      userProfile?.isProfileComplete &&
      normalizeAppRole(existingUser.userRole) &&
      normalizeAppRole(existingUser.userRole) !== normalizeAppRole(normalizedRole)
    ) {
      await t.rollback();
      return errorResponse(
        res,
        403,
        'Account role is locked after setup. Please sign in with an authorized account for another role.'
      );
    }

    if (!userProfile) {
      await UserProfile.create({
        user_id: userId,
        fullName,
        latitude,
        longitude,
        isProfileComplete: true
      }, { transaction: t });
    } else {
      await userProfile.update({
        fullName,
        latitude,
        longitude,
        isProfileComplete: true
      }, { transaction: t });
    }

    // Update role and basic info in User table as well
    await User.update({ 
      userRole: normalizedRole,
      userName: fullName,
      latitude,
      longitude 
    }, { where: { userId }, transaction: t });

    // Step 2: Conditional Role Execution
    if (normalizedRole === 'shopkeeper') {
      const existingBusiness = await BusinessProfile.findOne({
        where: { userId, is_deleted: false },
        order: [['id', 'DESC']],
        transaction: t,
      });

      const alreadySubmitted = Boolean(
        existingBusiness &&
          (existingBusiness.is_verified ||
            existingBusiness.submitted_at ||
            ['under_review', 'approved', 'rejected'].includes(
              String(existingBusiness.verification_status || '').toLowerCase()
            ))
      );

      const businessData = {
        userId,
        businessName,
        operatingHours,
        bannerUrl,
        ...(alreadySubmitted
          ? {}
          : {
              verification_status: 'draft',
              is_verified: false,
              terms_accepted: false,
              submitted_at: null,
            }),
      };

      if (existingBusiness) {
        await existingBusiness.update(businessData, { transaction: t });
      } else {
        await BusinessProfile.create(businessData, { transaction: t });
      }
    } else if (normalizedRole === 'provider') {
      // Ensure ServiceProviderProfile is created/updated for marketplace & worker assignments
      let categoryId = null;
      if (serviceCategory && typeof serviceCategory === 'string' && serviceCategory.trim()) {
        const catName = serviceCategory.trim();
        let cat = await ServiceCategory.findOne({
          where: sequelize.where(
            sequelize.fn('LOWER', sequelize.col('serviceCategoryName')),
            catName.toLowerCase()
          ),
          transaction: t,
        });
        if (!cat) {
          cat = await ServiceCategory.create({
            serviceCategoryName: catName.charAt(0).toUpperCase() + catName.slice(1),
            is_active: true,
            is_deleted: false,
          }, { transaction: t });
        }
        categoryId = cat.serviceCategoryId;
      }

      const existingSp = await ServiceProviderProfile.findOne({ where: { user_id: userId }, transaction: t });
      const spAlreadySubmitted = Boolean(
        existingSp &&
          (existingSp.is_verified ||
            existingSp.submitted_at ||
            existingSp.terms_accepted ||
            ['verified', 'approved', 'rejected'].includes(
              String(existingSp.verification_status || '').toLowerCase()
            ))
      );
      const spData = {
        user_id: userId,
        service_category_id: categoryId,
        business_name: req.body.businessName || req.body.fullName || 'Service Provider',
        description: serviceCategory || 'Service Provider',
        experience: req.body.experience || '1+ years',
        hourly_rate: hourlyRate || 0,
        is_active: true,
        is_deleted: false,
        ...(spAlreadySubmitted
          ? {}
          : {
              is_verified: false,
              verification_status: 'not_submitted',
              terms_accepted: false,
              submitted_at: null,
            }),
      };
      if (existingSp) {
        await existingSp.update(spData, { transaction: t });
      } else {
        await ServiceProviderProfile.create(spData, { transaction: t });
      }
    } else if (normalizedRole === 'society_admin') {
      const societyName = (req.body.societyName || '').trim();
      if (societyName) {
        let society = await SocietyProfile.findOne({
          where: { user_id: userId, is_deleted: false },
          transaction: t,
        });
        if (!society) {
          society = await SocietyProfile.create({
            user_id: userId,
            society_name: societyName,
            address: req.body.address || null,
            latitude: latitude || null,
            longitude: longitude || null,
            created_by: userId,
            created_at: new Date(),
          }, { transaction: t });

          await SocietyMember.create({
            society_id: society.id,
            user_id: userId,
            role: 'admin',
            flat_no: req.body.flatNumber || null,
            status: 'active',
            joined_at: new Date(),
            created_by: userId,
            created_at: new Date(),
          }, { transaction: t });
        } else {
          await society.update({
            society_name: societyName,
            latitude: latitude || society.latitude,
            longitude: longitude || society.longitude,
          }, { transaction: t });
        }
      }
    }

    await t.commit();
    return successResponse(res, 200, "Profile setup completed successfully.");
  } catch (error) {
    await t.rollback();
    next(error);
  }
};

/**
 * POST /api/v1/user-profile/upload-banner
 * Upload shop/provider banner image via multer.
 * Returns the hosted URL to save in BusinessProfile.bannerUrl.
 */
export const uploadBanner = [
  // multer middleware: accepts single file with field name 'banner'
  uploadImage('banners').single('banner'),
  async (req, res, next) => {
    try {
      if (!req.file) {
        return errorResponse(res, 400, "No image file provided. Send as multipart/form-data with field name 'banner'.");
      }
      const bannerUrl = getImageUrl(req, req.file, 'banners');
      return successResponse(res, 200, 'Banner uploaded successfully.', { bannerUrl });
    } catch (error) {
      next(error);
    }
  }
];

