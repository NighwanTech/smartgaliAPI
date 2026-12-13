import bcrypt from 'bcrypt';
import { Op } from 'sequelize';
import sequelize from '../../config/db.js';
import User from './user.model.js';
import Role from '../role/role.model.js';
import UserProfile from '../userProfile/userProfile.model.js';
import UserRole from '../permission/user_role.model.js';
import ServiceProviderProfile from '../service_provider_profile/service_provider_profile.model.js';
import BusinessProfile from '../business_profile/business_profile.model.js';
import SocietyMember from '../society_member/society_member.model.js';
import {
  isSuperAdminUser,
  isGlobalAdminUser,
  normalizeAppRole,
} from '../../middleware/auth.middleware.js';
import { audit } from '../audit_log/audit_log.service.js';
import { invalidateUserPermissionCache } from '../permission/permission.service.js';

const SALT_ROUNDS = 10;

export const PLATFORM_ROLE_CATALOG = [
  {
    key: 'resident',
    dbRole: 'resident',
    pbacCode: 'RESIDENT',
    label: 'Resident / Customer',
    description: 'Super Home, local shops ordering, service bookings, and society community features.',
    aliases: ['resident', 'user', 'member', 'customer', 'resident_business', 'RESIDENT'],
    superAdminOnly: false,
  },
  {
    key: 'service_provider',
    dbRole: 'service_provider',
    pbacCode: 'SERVICE_PROVIDER',
    label: 'Service Provider',
    description: 'Locked to Provider Center, service catalog CRUD, bookings queue, and KYC.',
    aliases: ['service_provider', 'provider', 'service provider', 'SERVICE_PROVIDER'],
    superAdminOnly: false,
  },
  {
    key: 'shopkeeper',
    dbRole: 'shopkeeper',
    pbacCode: 'BUSINESS_OWNER',
    label: 'Business Owner / Shopkeeper',
    description: 'Locked to Business Hub, store products, offers, leads, and merchant orders.',
    aliases: ['shopkeeper', 'business', 'business_owner', 'business owner', 'BUSINESS_OWNER'],
    superAdminOnly: false,
  },
  {
    key: 'society_admin',
    dbRole: 'society_admin',
    pbacCode: 'SOCIETY_ADMIN',
    label: 'Society Admin',
    description: 'Society management, residents, complaints, and gate operations plus Resident views.',
    aliases: ['society_admin', 'society admin', 'society', 'SOCIETY_ADMIN'],
    superAdminOnly: false,
  },
  {
    key: 'staff',
    dbRole: 'staff',
    pbacCode: 'STAFF',
    label: 'Society Staff / Field Ops',
    description: 'Society operations, security, and complaint field handling.',
    aliases: ['staff', 'STAFF'],
    superAdminOnly: false,
  },
  {
    key: 'moderator',
    dbRole: 'moderator',
    pbacCode: 'MODERATOR',
    label: 'Content Moderator',
    description: 'Community post pinning and abuse moderation.',
    aliases: ['moderator', 'MODERATOR'],
    superAdminOnly: false,
  },
  {
    key: 'admin',
    dbRole: 'admin',
    pbacCode: 'ADMIN',
    label: 'Platform Admin',
    description: 'Operational Admin access for KYC verification, categories, services, and residents.',
    aliases: ['admin', 'marketplace_admin', 'ADMIN'],
    superAdminOnly: true,
  },
  {
    key: 'super_admin',
    dbRole: 'super_admin',
    pbacCode: 'SUPER_ADMIN',
    label: 'Super Administrator',
    description: 'Unrestricted governance across system roles, permissions, and platform admins.',
    aliases: ['super_admin', 'superadmin', 'super admin', 'SUPER_ADMIN'],
    superAdminOnly: true,
  },
  {
    key: 'guest',
    dbRole: 'guest',
    pbacCode: 'GUEST',
    label: 'Guest User',
    description: 'Read-only discovery access without resident or partner workspaces.',
    aliases: ['guest', 'GUEST'],
    superAdminOnly: false,
  },
];

const SYSTEM_PBAC_CODES = new Set(
  PLATFORM_ROLE_CATALOG.map((r) => r.pbacCode).filter(Boolean),
);

const serviceError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

export const resolveCanonicalRoleSpec = (rawRole) => {
  const raw = String(rawRole || '').trim().toLowerCase();
  if (!raw) return null;
  for (const spec of PLATFORM_ROLE_CATALOG) {
    if (
      spec.key === raw ||
      spec.dbRole === raw ||
      spec.aliases.some((alias) => alias.toLowerCase() === raw)
    ) {
      return spec;
    }
  }
  const normalized = normalizeAppRole(raw);
  if (normalized === 'provider') return PLATFORM_ROLE_CATALOG.find((r) => r.key === 'service_provider');
  if (normalized === 'business') return PLATFORM_ROLE_CATALOG.find((r) => r.key === 'shopkeeper');
  return PLATFORM_ROLE_CATALOG.find((r) => r.key === normalized || r.dbRole === normalized) || null;
};

const getNormalizedCategoryKey = (rawRole) => {
  const spec = resolveCanonicalRoleSpec(rawRole);
  return spec ? spec.key : (normalizeAppRole(rawRole) || 'resident');
};

const sanitizeUserPayload = (userRow, extra = {}) => {
  const plain = typeof userRow.toJSON === 'function' ? userRow.toJSON() : { ...userRow };
  delete plain.password;
  delete plain.currentOtp;
  delete plain.otpExpiresAt;
  delete plain.otpSentAt;
  delete plain.otpResendCount;
  delete plain.otpBlockedUntil;

  const rawRole = plain.userRole || plain.user_role || 'resident';
  const spec = resolveCanonicalRoleSpec(rawRole);
  const profile = extra.profile ?? plain.profile ?? null;

  return {
    ...plain,
    userRole: rawRole,
    normalizedRole: spec ? spec.key : getNormalizedCategoryKey(rawRole),
    roleLabel: spec ? spec.label : rawRole,
    fullName: profile?.fullName || plain.userName || null,
    locationName: profile?.locationName || null,
    avatarUrl: profile?.avatarUrl || null,
    bio: profile?.bio || null,
    isProfileComplete: Boolean(profile?.isProfileComplete),
    isOnline: Boolean(profile?.is_online),
    lastSeen: profile?.last_seen || null,
    pbacRoles: Array.isArray(plain.roles)
      ? plain.roles.map((r) => ({
          roleId: r.roleId,
          role_code: r.role_code,
          roleName: r.roleName,
          scope: r.scope,
        }))
      : [],
    ...extra,
    profile,
  };
};

const USER_PROFILE_DIRECTORY_ATTRIBUTES = [
  'userProfileId',
  'user_id',
  'fullName',
  'bio',
  'avatarUrl',
  'locationName',
  'isProfileComplete',
  'is_online',
  'last_seen',
];

/**
 * Deduplicate User rows defensively by numeric userId so legacy 1:N rows
 * in child profile tables can never duplicate directory entries.
 */
const dedupeUsersById = (users = []) => {
  const seen = new Set();
  const unique = [];
  for (const u of users) {
    const uid = Number(u?.userId);
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    unique.push(u);
  }
  return unique;
};

/**
 * Build directory WHERE clause without joining user_profiles on User queries,
 * preventing LEFT OUTER JOIN row multiplication when a user has legacy
 * duplicate user_profiles records.
 */
const buildDirectoryWhere = async (filters = {}) => {
  const where = { is_deleted: false };
  const andClauses = [];

  if (filters.role && filters.role !== 'all') {
    const spec = resolveCanonicalRoleSpec(filters.role);
    if (spec) {
      where.userRole = { [Op.in]: spec.aliases };
    } else {
      where.userRole = String(filters.role).trim();
    }
  }

  if (filters.status && filters.status !== 'all') {
    const s = String(filters.status).toLowerCase().trim();
    if (s === 'blocked') {
      where.is_active = false;
    } else if (s === 'active') {
      where.is_active = true;
      where.status = 'active';
    } else if (['inactive', 'pending'].includes(s)) {
      where.status = s;
    }
  }

  if (filters.verified === 'true' || filters.verified === true) {
    where.is_verified = true;
  } else if (filters.verified === 'false' || filters.verified === false) {
    where.is_verified = false;
  }

  if (filters.phone) {
    const clean = String(filters.phone).replace(/\D/g, '').slice(-10);
    if (clean) {
      where.phone = { [Op.like]: `%${clean}%` };
    }
  }

  if (filters.search && String(filters.search).trim()) {
    const q = String(filters.search).trim();
    const numericId = /^\d+$/.test(q) ? Number(q) : null;
    const matchingProfiles = await UserProfile.findAll({
      where: {
        is_deleted: false,
        [Op.or]: [
          { fullName: { [Op.like]: `%${q}%` } },
          { locationName: { [Op.like]: `%${q}%` } },
        ],
      },
      attributes: ['user_id'],
      raw: true,
    });
    const matchedProfileUserIds = Array.from(
      new Set(matchingProfiles.map((p) => Number(p.user_id)).filter(Boolean)),
    );

    const orClauses = [
      { userName: { [Op.like]: `%${q}%` } },
      { email: { [Op.like]: `%${q}%` } },
      { phone: { [Op.like]: `%${q}%` } },
      { userRole: { [Op.like]: `%${q}%` } },
    ];
    if (matchedProfileUserIds.length > 0) {
      orClauses.push({ userId: { [Op.in]: matchedProfileUserIds } });
    }
    if (numericId) {
      orClauses.push({ userId: numericId });
    }
    andClauses.push({ [Op.or]: orClauses });
  }

  if (andClauses.length > 0) {
    where[Op.and] = andClauses;
  }
  return where;
};

const SAFE_USER_ATTRIBUTES = [
  'userId',
  'userName',
  'email',
  'phone',
  'userRole',
  'is_verified',
  'status',
  'is_active',
  'last_login',
  'remark',
  'created_at',
  'updatedAt',
];

const attachPartnerSummaries = async (users) => {
  const uniqueUsers = dedupeUsersById(users);
  if (uniqueUsers.length === 0) return [];
  const userIds = uniqueUsers.map((u) => Number(u.userId)).filter(Boolean);
  if (userIds.length === 0) return uniqueUsers.map((u) => sanitizeUserPayload(u));

  const [profiles, providers, businesses, societyMembers, userRoleLinks] = await Promise.all([
    UserProfile.findAll({
      where: { user_id: { [Op.in]: userIds }, is_deleted: false },
      attributes: USER_PROFILE_DIRECTORY_ATTRIBUTES,
      order: [['isProfileComplete', 'DESC'], ['userProfileId', 'DESC']],
    }),
    ServiceProviderProfile.findAll({
      where: { user_id: { [Op.in]: userIds }, is_deleted: false },
      attributes: ['id', 'user_id', 'business_name', 'verification_status', 'is_verified', 'is_online'],
    }),
    BusinessProfile.findAll({
      where: { userId: { [Op.in]: userIds }, is_deleted: false },
      attributes: ['id', 'userId', 'businessName', 'serviceCategory', 'verification_status', 'is_verified'],
    }),
    SocietyMember.findAll({
      where: { user_id: { [Op.in]: userIds }, is_deleted: false },
      attributes: ['user_id', 'society_id', 'role', 'status'],
    }),
    UserRole.findAll({
      where: { user_id: { [Op.in]: userIds } },
      include: [
        {
          model: Role,
          as: 'role',
          required: true,
          where: { is_deleted: false, is_active: true },
          attributes: ['roleId', 'role_code', 'roleName', 'scope', 'is_system_role'],
        },
      ],
    }),
  ]);

  const profileByUser = new Map();
  for (const p of profiles) {
    const uid = Number(p.user_id);
    const json = p.toJSON();
    if (!profileByUser.has(uid)) {
      profileByUser.set(uid, json);
    } else {
      const existing = profileByUser.get(uid);
      if (!existing.fullName && json.fullName) existing.fullName = json.fullName;
      if (!existing.locationName && json.locationName) existing.locationName = json.locationName;
      if (!existing.avatarUrl && json.avatarUrl) existing.avatarUrl = json.avatarUrl;
      if (!existing.bio && json.bio) existing.bio = json.bio;
    }
  }
  const providerByUser = new Map(providers.map((p) => [Number(p.user_id), p.toJSON()]));
  const businessByUser = new Map(businesses.map((b) => [Number(b.userId), b.toJSON()]));
  const membershipsByUser = new Map();
  for (const m of societyMembers) {
    const uid = Number(m.user_id);
    if (!membershipsByUser.has(uid)) membershipsByUser.set(uid, []);
    membershipsByUser.get(uid).push(m.toJSON());
  }
  const pbacRolesByUser = new Map();
  for (const link of userRoleLinks) {
    const uid = Number(link.user_id);
    if (!link.role) continue;
    if (!pbacRolesByUser.has(uid)) pbacRolesByUser.set(uid, []);
    pbacRolesByUser.get(uid).push(link.role.toJSON());
  }

  return uniqueUsers.map((u) => {
    const uid = Number(u.userId);
    const plainRoles = pbacRolesByUser.get(uid) || [];
    return sanitizeUserPayload(
      { ...(typeof u.toJSON === 'function' ? u.toJSON() : u), roles: plainRoles },
      {
        profile: profileByUser.get(uid) || null,
        providerProfile: providerByUser.get(uid) || null,
        businessProfile: businessByUser.get(uid) || null,
        societyMemberships: membershipsByUser.get(uid) || [],
      },
    );
  });
};

const computeDirectorySummary = async () => {
  const rows = await User.findAll({
    where: { is_deleted: false },
    attributes: ['userRole', 'is_active', 'is_verified', 'status'],
    raw: true,
  });

  const byRole = {
    resident: 0,
    service_provider: 0,
    shopkeeper: 0,
    society_admin: 0,
    staff: 0,
    moderator: 0,
    admin: 0,
    super_admin: 0,
    guest: 0,
  };

  let activeUsers = 0;
  let verifiedUsers = 0;
  let blockedUsers = 0;

  for (const row of rows) {
    const key = getNormalizedCategoryKey(row.userRole);
    byRole[key] = (byRole[key] || 0) + 1;
    if (row.is_active) activeUsers += 1;
    else blockedUsers += 1;
    if (row.is_verified) verifiedUsers += 1;
  }

  return {
    totalUsers: rows.length,
    activeUsers,
    verifiedUsers,
    blockedUsers,
    byRole,
  };
};

const assertActorCanManageTarget = (targetUser, desiredDbRole, actorUser) => {
  if (!actorUser) return;
  const isActorSuper = isSuperAdminUser(actorUser);
  const isTargetSuper = isSuperAdminUser(targetUser);
  const isTargetAdmin = isGlobalAdminUser(targetUser);

  if (!isActorSuper) {
    if (isTargetSuper) {
      throw serviceError('Forbidden: Only Super Administrators can modify Super Admin accounts.', 403);
    }
    if (isTargetAdmin && desiredDbRole && desiredDbRole !== getNormalizedCategoryKey(targetUser.userRole)) {
      throw serviceError('Forbidden: Only Super Administrators can modify Administrator account roles.', 403);
    }
    if (isTargetAdmin && !desiredDbRole) {
      throw serviceError('Forbidden: Only Super Administrators can modify Administrator accounts.', 403);
    }
    if (desiredDbRole && ['super_admin', 'admin'].includes(desiredDbRole)) {
      throw serviceError('Forbidden: Only Super Administrators can grant Admin or Super Admin privileges.', 403);
    }
  }
};

const ensureUniqueContact = async ({ email, phone, excludeUserId = null, transaction = null }) => {
  if (email !== undefined && email !== null && String(email).trim() !== '') {
    const cleanEmail = String(email).trim().toLowerCase();
    const where = { email: cleanEmail, is_deleted: false };
    if (excludeUserId) where.userId = { [Op.ne]: excludeUserId };
    const existing = await User.findOne({ where, transaction });
    if (existing) {
      throw serviceError('Email address is already in use by another account.', 409);
    }
  }
  if (phone !== undefined && phone !== null && String(phone).trim() !== '') {
    const cleanPhone = String(phone).trim();
    const where = { phone: cleanPhone, is_deleted: false };
    if (excludeUserId) where.userId = { [Op.ne]: excludeUserId };
    const existing = await User.findOne({ where, transaction });
    if (existing) {
      throw serviceError('Phone number is already registered to another account.', 409);
    }
  }
};

const syncSystemRoleRecord = async (targetUserId, canonicalDbRole, actorId, transaction) => {
  const spec = resolveCanonicalRoleSpec(canonicalDbRole);
  if (!spec || !spec.pbacCode) return;

  const systemRoles = await Role.findAll({
    where: {
      role_code: { [Op.in]: Array.from(SYSTEM_PBAC_CODES) },
      is_deleted: false,
    },
    transaction,
  });

  const targetSystemRole = systemRoles.find((r) => r.role_code === spec.pbacCode);
  const systemRoleIds = systemRoles.map((r) => r.roleId);

  if (systemRoleIds.length > 0) {
    await UserRole.destroy({
      where: {
        user_id: targetUserId,
        role_id: { [Op.in]: systemRoleIds },
      },
      transaction,
    });
  }

  if (targetSystemRole) {
    await UserRole.create(
      {
        user_id: targetUserId,
        role_id: targetSystemRole.roleId,
        assigned_by: actorId || null,
      },
      { transaction },
    );
  }
};

export const getEnrichedUserById = async (userId) => {
  const user = await User.findOne({
    where: { userId, is_deleted: false },
    attributes: SAFE_USER_ATTRIBUTES,
  });
  if (!user) return null;
  const enriched = await attachPartnerSummaries([user]);
  return enriched[0] || null;
};

export const getRoleCatalog = async (actorUser) => {
  const [dbRoles, summary] = await Promise.all([
    Role.findAll({
      where: { is_deleted: false, is_active: true },
      attributes: ['roleId', 'role_code', 'roleName', 'roleDescription', 'scope', 'is_system_role'],
      order: [['roleId', 'ASC']],
    }),
    computeDirectorySummary(),
  ]);

  const isSuper = isSuperAdminUser(actorUser);
  return {
    canManageAdminRoles: isSuper,
    appRoles: PLATFORM_ROLE_CATALOG.map((item) => ({
      ...item,
      userCount: summary.byRole[item.key] || 0,
      assignable: !item.superAdminOnly || isSuper,
    })),
    pbacRoles: dbRoles.map((r) => r.toJSON()),
    summary,
  };
};

export const getUsersDirectory = async (filters = {}) => {
  const page = Math.max(1, Number(filters.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(filters.limit) || 20));
  const offset = (page - 1) * limit;
  const where = await buildDirectoryWhere(filters);

  let order = [['userId', 'DESC']];
  if (filters.sortBy === 'oldest') order = [['userId', 'ASC']];
  else if (filters.sortBy === 'name') order = [['userName', 'ASC'], ['userId', 'DESC']];
  else if (filters.sortBy === 'recent_login') order = [['last_login', 'DESC'], ['userId', 'DESC']];

  const [countResult, rows, summary] = await Promise.all([
    User.count({
      where,
      distinct: true,
      col: 'userId',
    }),
    User.findAll({
      where,
      attributes: SAFE_USER_ATTRIBUTES,
      order,
      limit,
      offset,
    }),
    computeDirectorySummary(),
  ]);

  const items = await attachPartnerSummaries(rows);
  const totalItems = Number(countResult) || 0;
  return {
    items,
    summary,
    pagination: {
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / limit)),
      currentPage: page,
      limit,
    },
  };
};

export const exportUsersDirectory = async (filters = {}) => {
  const where = await buildDirectoryWhere(filters);
  const rows = await User.findAll({
    where,
    attributes: SAFE_USER_ATTRIBUTES,
    order: [['userId', 'DESC']],
  });
  const items = await attachPartnerSummaries(rows);
  return {
    total: items.length,
    generatedAt: new Date().toISOString(),
    items,
  };
};

export const createUser = async (userData, actorUser = null) => {
  const actorId = actorUser?.id || actorUser?.userId || null;
  const requestedRole = userData.userRole || userData.role || 'resident';
  const roleSpec = resolveCanonicalRoleSpec(requestedRole);
  if (!roleSpec) {
    throw serviceError(`Invalid role "${requestedRole}".`, 400);
  }

  if (actorUser && !isSuperAdminUser(actorUser) && ['super_admin', 'admin'].includes(roleSpec.dbRole)) {
    throw serviceError('Forbidden: Only Super Administrators can create Admin or Super Admin accounts.', 403);
  }

  const email = userData.email ? String(userData.email).trim().toLowerCase() : null;
  const phone = userData.phone ? String(userData.phone).trim() : null;
  if (!email && !phone) {
    throw serviceError('Either email or phone number is required.', 400);
  }

  const createdId = await sequelize.transaction(async (transaction) => {
    await ensureUniqueContact({ email, phone, transaction });

    let passwordHash = userData.password || null;
    if (passwordHash && !String(passwordHash).startsWith('$2')) {
      passwordHash = await bcrypt.hash(String(passwordHash), SALT_ROUNDS);
    }

    const newUser = await User.create(
      {
        userName: userData.userName || userData.fullName || null,
        email,
        phone,
        password: passwordHash,
        userRole: roleSpec.dbRole,
        is_verified: userData.is_verified !== undefined ? Boolean(userData.is_verified) : true,
        is_active: userData.is_active !== undefined ? Boolean(userData.is_active) : true,
        status: userData.status || 'active',
        remark: userData.remark || null,
        created_by: actorId,
        created_at: new Date(),
        updatedAt: new Date(),
      },
      { transaction },
    );

    await UserProfile.create(
      {
        user_id: newUser.userId,
        fullName: userData.fullName || userData.userName || null,
        locationName: userData.locationName || null,
        bio: userData.bio || null,
        isProfileComplete: userData.isProfileComplete !== undefined
          ? Boolean(userData.isProfileComplete)
          : Boolean(userData.fullName || userData.userName),
        is_active: true,
        is_deleted: false,
        created_by: actorId,
        created_at: new Date(),
        updatedAt: new Date(),
      },
      { transaction },
    );

    await syncSystemRoleRecord(newUser.userId, roleSpec.dbRole, actorId, transaction);

    await audit({
      actorId,
      action: 'USER_CREATED',
      targetType: 'user',
      targetId: newUser.userId,
      after: {
        userId: newUser.userId,
        userRole: newUser.userRole,
        email: newUser.email,
        phone: newUser.phone,
      },
    });

    return newUser.userId;
  });

  await invalidateUserPermissionCache(createdId);
  return await getEnrichedUserById(createdId);
};

export const getAllUsers = async (filters = {}) => {
  if (
    filters.directory === 'true' ||
    filters.paginated === 'true' ||
    filters.page !== undefined ||
    filters.limit !== undefined
  ) {
    return await getUsersDirectory(filters);
  }
  const where = await buildDirectoryWhere(filters);
  const rows = await User.findAll({
    where,
    attributes: SAFE_USER_ATTRIBUTES,
    order: [['userId', 'DESC']],
  });
  return await attachPartnerSummaries(rows);
};

export const getUserById = async (userId) => {
  return await getEnrichedUserById(userId);
};

export const updateUser = async (userId, updateData, actorUser = null) => {
  const actorId = actorUser?.id || actorUser?.userId || null;
  const targetUser = await User.findOne({
    where: { userId, is_deleted: false },
    include: [{ model: UserProfile, as: 'profile', required: false }],
  });
  if (!targetUser) return null;

  const requestedRoleRaw = updateData.userRole ?? updateData.role;
  let roleSpec = null;
  if (requestedRoleRaw !== undefined && requestedRoleRaw !== null && String(requestedRoleRaw).trim() !== '') {
    roleSpec = resolveCanonicalRoleSpec(requestedRoleRaw);
    if (!roleSpec) {
      throw serviceError(`Invalid role "${requestedRoleRaw}".`, 400);
    }
  }

  assertActorCanManageTarget(targetUser, roleSpec ? roleSpec.dbRole : null, actorUser);

  if (actorId && Number(actorId) === Number(userId)) {
    if (updateData.is_active === false || (updateData.status && updateData.status !== 'active')) {
      throw serviceError('Cannot deactivate or suspend your own active account.', 400);
    }
    if (roleSpec && roleSpec.dbRole !== resolveCanonicalRoleSpec(targetUser.userRole)?.dbRole) {
      throw serviceError('Cannot change your own account role from this workspace.', 400);
    }
  }

  const beforeSnapshot = {
    userName: targetUser.userName,
    email: targetUser.email,
    phone: targetUser.phone,
    userRole: targetUser.userRole,
    status: targetUser.status,
    is_active: targetUser.is_active,
    is_verified: targetUser.is_verified,
    fullName: targetUser.profile?.fullName || null,
    locationName: targetUser.profile?.locationName || null,
  };

  await sequelize.transaction(async (transaction) => {
    const email = updateData.email !== undefined
      ? (updateData.email ? String(updateData.email).trim().toLowerCase() : null)
      : targetUser.email;
    const phone = updateData.phone !== undefined
      ? (updateData.phone ? String(updateData.phone).trim() : null)
      : targetUser.phone;

    await ensureUniqueContact({ email, phone, excludeUserId: userId, transaction });

    const userPatch = {
      updated_by: actorId,
      updatedAt: new Date(),
    };
    if (updateData.userName !== undefined) userPatch.userName = updateData.userName ? String(updateData.userName).trim() : null;
    if (updateData.email !== undefined) userPatch.email = email;
    if (updateData.phone !== undefined) userPatch.phone = phone;
    if (updateData.is_verified !== undefined) userPatch.is_verified = Boolean(updateData.is_verified);
    if (updateData.is_active !== undefined) userPatch.is_active = Boolean(updateData.is_active);
    if (updateData.status !== undefined && ['active', 'inactive', 'pending'].includes(updateData.status)) {
      userPatch.status = updateData.status;
    }
    if (updateData.is_muted !== undefined) userPatch.is_muted = Boolean(updateData.is_muted);
    if (updateData.remark !== undefined) userPatch.remark = updateData.remark;
    if (roleSpec) userPatch.userRole = roleSpec.dbRole;
    if (updateData.password && String(updateData.password).trim().length >= 6) {
      userPatch.password = await bcrypt.hash(String(updateData.password).trim(), SALT_ROUNDS);
    }

    await targetUser.update(userPatch, { transaction });

    const profilePatch = {
      updated_by: actorId,
      updatedAt: new Date(),
    };
    let shouldTouchProfile = false;
    if (updateData.fullName !== undefined) {
      profilePatch.fullName = updateData.fullName ? String(updateData.fullName).trim() : null;
      shouldTouchProfile = true;
    }
    if (updateData.locationName !== undefined) {
      profilePatch.locationName = updateData.locationName ? String(updateData.locationName).trim() : null;
      shouldTouchProfile = true;
    }
    if (updateData.bio !== undefined) {
      profilePatch.bio = updateData.bio ? String(updateData.bio).trim() : null;
      shouldTouchProfile = true;
    }
    if (updateData.isProfileComplete !== undefined) {
      profilePatch.isProfileComplete = Boolean(updateData.isProfileComplete);
      shouldTouchProfile = true;
    }

    if (shouldTouchProfile) {
      const [updatedCount] = await UserProfile.update(profilePatch, {
        where: { user_id: userId, is_deleted: false },
        transaction,
      });
      if (!updatedCount) {
        await UserProfile.create(
          {
            user_id: userId,
            fullName: profilePatch.fullName ?? targetUser.userName ?? null,
            locationName: profilePatch.locationName ?? null,
            bio: profilePatch.bio ?? null,
            isProfileComplete: profilePatch.isProfileComplete ?? true,
            is_active: true,
            is_deleted: false,
            created_by: actorId,
            created_at: new Date(),
            ...profilePatch,
          },
          { transaction },
        );
      }
    }

    if (roleSpec) {
      await syncSystemRoleRecord(userId, roleSpec.dbRole, actorId, transaction);
    }

    await audit({
      actorId,
      action: 'USER_UPDATED',
      targetType: 'user',
      targetId: userId,
      before: beforeSnapshot,
      after: {
        userName: userPatch.userName ?? beforeSnapshot.userName,
        email,
        phone,
        userRole: userPatch.userRole ?? beforeSnapshot.userRole,
        status: userPatch.status ?? beforeSnapshot.status,
        is_active: userPatch.is_active ?? beforeSnapshot.is_active,
        is_verified: userPatch.is_verified ?? beforeSnapshot.is_verified,
        fullName: profilePatch.fullName ?? beforeSnapshot.fullName,
        locationName: profilePatch.locationName ?? beforeSnapshot.locationName,
      },
    });
  });

  await invalidateUserPermissionCache(userId);
  return await getEnrichedUserById(userId);
};

export const changeUserAppRole = async (targetUserId, { role, pbacRoleIds, reason } = {}, actorUser) => {
  const actorId = actorUser?.id || actorUser?.userId || null;
  const spec = resolveCanonicalRoleSpec(role);
  if (!spec) {
    throw serviceError(`Invalid role "${role}". Please select a valid SmartGali role.`, 400);
  }

  const targetUser = await User.findOne({ where: { userId: targetUserId, is_deleted: false } });
  if (!targetUser) return null;

  assertActorCanManageTarget(targetUser, spec.dbRole, actorUser);

  if (actorId && Number(actorId) === Number(targetUserId)) {
    throw serviceError('You cannot change your own active administrator role.', 400);
  }

  const previousRole = targetUser.userRole;

  await sequelize.transaction(async (transaction) => {
    await targetUser.update(
      {
        userRole: spec.dbRole,
        ...(reason ? { remark: String(reason).trim() } : {}),
        updated_by: actorId,
        updatedAt: new Date(),
      },
      { transaction },
    );

    if (Array.isArray(pbacRoleIds)) {
      const requestedRoles = await Role.findAll({
        where: {
          roleId: { [Op.in]: pbacRoleIds },
          is_deleted: false,
          is_active: true,
        },
        transaction,
      });

      if (!isSuperAdminUser(actorUser)) {
        const hasPrivileged = requestedRoles.some((r) => ['SUPER_ADMIN', 'ADMIN'].includes(r.role_code));
        if (hasPrivileged) {
          throw serviceError('Forbidden: Only Super Administrators can assign Admin or Super Admin RBAC roles.', 403);
        }
      }

      await UserRole.destroy({ where: { user_id: targetUserId }, transaction });
      if (requestedRoles.length > 0) {
        await UserRole.bulkCreate(
          requestedRoles.map((r) => ({
            user_id: targetUserId,
            role_id: r.roleId,
            assigned_by: actorId,
          })),
          { transaction },
        );
      } else {
        await syncSystemRoleRecord(targetUserId, spec.dbRole, actorId, transaction);
      }
    } else {
      await syncSystemRoleRecord(targetUserId, spec.dbRole, actorId, transaction);
    }

    await audit({
      actorId,
      action: 'USER_ROLE_CHANGED',
      targetType: 'user',
      targetId: targetUserId,
      before: { userRole: previousRole },
      after: { userRole: spec.dbRole, normalizedRole: spec.key, reason: reason || null },
    });
  });

  await invalidateUserPermissionCache(targetUserId);
  const updatedUser = await getEnrichedUserById(targetUserId);
  return {
    previousRole,
    newRole: spec.dbRole,
    user: updatedUser,
  };
};

export const softDeleteUser = async (userId, deletedRemarks, updated_by, actorUser = null) => {
  const actorId = updated_by || actorUser?.id || actorUser?.userId || null;
  const user = await User.findOne({ where: { userId, is_deleted: false } });
  if (!user) return null;

  assertActorCanManageTarget(user, null, actorUser);
  if (actorId && Number(actorId) === Number(userId)) {
    throw serviceError('Cannot delete your own active account.', 400);
  }

  const updated = await user.update({
    is_deleted: true,
    is_active: false,
    status: 'inactive',
    deletedRemarks,
    updated_by: actorId,
    updatedAt: new Date(),
  });
  await invalidateUserPermissionCache(userId);
  await audit({
    actorId,
    action: 'USER_DELETED',
    targetType: 'user',
    targetId: userId,
    before: { userRole: user.userRole, is_active: user.is_active },
    after: { deletedRemarks: deletedRemarks || null },
  });
  return updated;
};

export const getUsersByRole = async (roleName) => {
  return await User.findAll({
    where: { is_deleted: false },
    include: [
      {
        model: Role,
        as: 'role',
        where: { roleName },
      },
      { model: UserProfile, as: 'profile' },
    ],
  });
};

export const blockUser = async (userId, actorUser = null) => {
  const actorId = actorUser?.id || actorUser?.userId || null;
  const user = await User.findOne({ where: { userId, is_deleted: false } });
  if (!user) return null;

  assertActorCanManageTarget(user, null, actorUser);
  if (actorId && Number(actorId) === Number(userId)) {
    throw serviceError('Cannot block your own active account.', 400);
  }

  await user.update({ is_active: false, status: 'inactive', updated_by: actorId, updatedAt: new Date() });
  await invalidateUserPermissionCache(userId);
  await audit({
    actorId,
    action: 'USER_BLOCKED',
    targetType: 'user',
    targetId: userId,
    before: { is_active: user.is_active, status: user.status },
    after: { is_active: false, status: 'inactive' },
  });
  return await getEnrichedUserById(userId);
};

export const unblockUser = async (userId, actorUser = null) => {
  const actorId = actorUser?.id || actorUser?.userId || null;
  const user = await User.findOne({ where: { userId, is_deleted: false } });
  if (!user) return null;

  assertActorCanManageTarget(user, null, actorUser);

  await user.update({ is_active: true, status: 'active', updated_by: actorId, updatedAt: new Date() });
  await invalidateUserPermissionCache(userId);
  await audit({
    actorId,
    action: 'USER_UNBLOCKED',
    targetType: 'user',
    targetId: userId,
    before: { is_active: user.is_active, status: user.status },
    after: { is_active: true, status: 'active' },
  });
  return await getEnrichedUserById(userId);
};

export const getPendingVerifications = async () => {
  return await User.findAll({
    where: { is_verified: false, is_deleted: false },
    attributes: SAFE_USER_ATTRIBUTES,
    include: buildUserDirectoryInclude(),
  });
};

export const getBlockedUsers = async () => {
  return await User.findAll({
    where: { is_active: false, is_deleted: false },
    attributes: SAFE_USER_ATTRIBUTES,
    include: buildUserDirectoryInclude(),
  });
};

export const verifyUser = async (userId, actorUser = null) => {
  const actorId = actorUser?.id || actorUser?.userId || null;
  const user = await User.findOne({ where: { userId, is_deleted: false } });
  if (!user) return null;
  await user.update({ is_verified: true, status: 'active', is_active: true, updated_by: actorId, updatedAt: new Date() });
  await audit({
    actorId,
    action: 'USER_VERIFIED',
    targetType: 'user',
    targetId: userId,
  });
  return await getEnrichedUserById(userId);
};

// Admin User Management (Super Admin Exclusive)
export const listAdminUsers = async () => {
  return await User.findAll({
    where: {
      is_deleted: false,
      userRole: {
        [Op.in]: ['super_admin', 'superadmin', 'super admin', 'admin', 'moderator'],
      },
    },
    attributes: ['userId', 'userName', 'email', 'phone', 'userRole', 'is_active', 'status', 'created_at', 'updatedAt'],
    include: [
      { model: UserProfile, as: 'profile', attributes: ['avatarUrl', 'fullName'] },
    ],
    order: [['userId', 'ASC']],
  });
};

export const createAdminUser = async (adminData, actorUser) => {
  const actorId = actorUser?.id || actorUser?.userId;
  const isActorSuperAdmin = isSuperAdminUser(actorUser);
  const targetRole = String(adminData.userRole || adminData.role || 'admin').toLowerCase().trim();

  if (['super_admin', 'superadmin', 'super admin'].includes(targetRole) && !isActorSuperAdmin) {
    throw new Error('Forbidden: Only Super Administrators can create Super Admin accounts.');
  }

  const newUser = await User.create({
    ...adminData,
    userRole: targetRole,
    status: 'active',
    is_active: true,
    created_by: actorId,
  });

  await audit({
    actorId,
    action: 'ADMIN_CREATED',
    targetType: 'user',
    targetId: newUser.userId,
    after: { userId: newUser.userId, userRole: newUser.userRole, email: newUser.email },
  });

  return newUser;
};

export const updateAdminUser = async (targetUserId, updateData, actorUser) => {
  const actorId = actorUser?.id || actorUser?.userId;
  const isActorSuperAdmin = isSuperAdminUser(actorUser);

  const targetUser = await User.findOne({ where: { userId: targetUserId, is_deleted: false } });
  if (!targetUser) return null;

  const isTargetSuperAdmin = isSuperAdminUser(targetUser);
  const newRole = updateData.userRole || updateData.role;

  if (!isActorSuperAdmin) {
    if (isTargetSuperAdmin) {
      throw new Error('Forbidden: Only Super Administrators can modify Super Admin accounts.');
    }
    if (newRole && ['super_admin', 'superadmin', 'super admin'].includes(String(newRole).toLowerCase().trim())) {
      throw new Error('Forbidden: Only Super Administrators can grant Super Admin privileges.');
    }
  }

  const before = targetUser.toJSON();
  const updated = await targetUser.update({
    ...updateData,
    ...(newRole ? { userRole: String(newRole).toLowerCase().trim() } : {}),
    updated_by: actorId,
    updatedAt: new Date(),
  });

  await audit({
    actorId,
    action: 'ADMIN_UPDATED',
    targetType: 'user',
    targetId: targetUserId,
    before: { userRole: before.userRole, is_active: before.is_active },
    after: { userRole: updated.userRole, is_active: updated.is_active },
  });

  await invalidateUserPermissionCache(targetUserId);
  return updated;
};

export const deactivateAdminUser = async (targetUserId, actorUser) => {
  const actorId = actorUser?.id || actorUser?.userId;
  const isActorSuperAdmin = isSuperAdminUser(actorUser);

  const targetUser = await User.findOne({ where: { userId: targetUserId, is_deleted: false } });
  if (!targetUser) return null;

  const isTargetSuperAdmin = isSuperAdminUser(targetUser);
  if (isTargetSuperAdmin && !isActorSuperAdmin) {
    throw new Error('Forbidden: Only Super Administrators can deactivate Super Admin accounts.');
  }

  const updated = await targetUser.update({
    is_active: false,
    status: 'inactive',
    updated_by: actorId,
    updatedAt: new Date(),
  });

  await audit({
    actorId,
    action: 'ADMIN_DEACTIVATED',
    targetType: 'user',
    targetId: targetUserId,
  });

  await invalidateUserPermissionCache(targetUserId);
  return updated;
};
