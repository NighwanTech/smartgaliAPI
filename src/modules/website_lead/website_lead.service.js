import { Op, fn, col } from 'sequelize';
import WebsiteLead, { WEBSITE_LEAD_STATUSES } from './website_lead.model.js';
import User from '../user/user.model.js';
import { emitNotification } from '../notification/notification.service.js';

let syncPromise = null;

/**
 * Ensures the `website_leads` MySQL table exists before running queries.
 */
export async function ensureWebsiteLeadTable() {
  if (!syncPromise) {
    syncPromise = WebsiteLead.sync({ alter: false }).catch((err) => {
      syncPromise = null;
      throw err;
    });
  }
  return syncPromise;
}

class HttpError extends Error {
  constructor(statusCode, message, errors = null) {
    super(message);
    this.statusCode = statusCode;
    this.errors = errors;
  }
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const cleanStr = (value) => (typeof value === 'string' ? value.trim() : String(value ?? '').trim());

export function serializeWebsiteLead(record) {
  if (!record) return null;
  const row = typeof record.toJSON === 'function' ? record.toJSON() : record;
  return {
    id: Number(row.id),
    fullName: row.full_name,
    phone: row.phone,
    email: row.email,
    city: row.city,
    organization: row.organization || 'Individual',
    role: row.role || 'Other',
    requirement: row.requirement,
    message: row.message,
    status: row.status || 'new',
    source: row.source || 'website_demo_form',
    locale: row.locale || 'en',
    adminNotes: row.admin_notes || '',
    assignedTo: row.assigned_to || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateAndNormalizePayload(payload = {}, { isUpdate = false } = {}) {
  const errors = {};
  const out = {};

  const fullName = payload.fullName ?? payload.full_name ?? payload.name;
  const phone = payload.phone ?? payload.phoneNumber ?? payload.phone_number;
  const email = payload.email;
  const city = payload.city;
  const organization = payload.organization ?? payload.organisation ?? payload.societyName;
  const role = payload.role;
  const requirement = payload.requirement ?? payload.customRequirement ?? payload.custom_requirement;
  const message = payload.message ?? payload.notes;
  const status = payload.status;
  const locale = payload.locale;
  const source = payload.source;
  const adminNotes = payload.adminNotes ?? payload.admin_notes;
  const assignedTo = payload.assignedTo ?? payload.assigned_to;

  if (!isUpdate || fullName !== undefined) {
    const val = cleanStr(fullName);
    if (!val || val.length < 2) {
      errors.fullName = 'Full name must be at least 2 characters.';
    } else if (val.length > 150) {
      errors.fullName = 'Full name must be at most 150 characters.';
    } else {
      out.full_name = val;
    }
  }

  if (!isUpdate || phone !== undefined) {
    const val = cleanStr(phone);
    const digits = val.replace(/\D/g, '');
    if (!val || digits.length < 10 || digits.length > 15) {
      errors.phone = 'Phone number must contain 10 to 15 digits.';
    } else {
      out.phone = val.slice(0, 30);
    }
  }

  if (!isUpdate || email !== undefined) {
    const val = cleanStr(email).toLowerCase();
    if (!val || !EMAIL_REGEX.test(val)) {
      errors.email = 'Please provide a valid email address.';
    } else if (val.length > 180) {
      errors.email = 'Email must be at most 180 characters.';
    } else {
      out.email = val;
    }
  }

  if (!isUpdate || city !== undefined) {
    const val = cleanStr(city);
    if (!val || val.length < 2) {
      errors.city = 'City is required.';
    } else {
      out.city = val.slice(0, 120);
    }
  }

  if (organization !== undefined || !isUpdate) {
    const val = cleanStr(organization);
    out.organization = (val || 'Individual').slice(0, 180);
  }

  if (role !== undefined || !isUpdate) {
    const val = cleanStr(role);
    out.role = (val || 'RWA').slice(0, 80);
  }

  if (!isUpdate || requirement !== undefined) {
    const val = cleanStr(requirement);
    if (!val || val.length < 2) {
      errors.requirement = 'Requirement is required (preset or custom).';
    } else {
      out.requirement = val.slice(0, 255);
    }
  }

  if (!isUpdate || message !== undefined) {
    const val = cleanStr(message);
    if (!val || val.length < 5) {
      errors.message = 'Message must be at least 5 characters.';
    } else {
      out.message = val;
    }
  }

  if (status !== undefined) {
    const normalizedStatus = cleanStr(status).toLowerCase();
    if (!WEBSITE_LEAD_STATUSES.includes(normalizedStatus)) {
      errors.status = `Status must be one of: ${WEBSITE_LEAD_STATUSES.join(', ')}.`;
    } else {
      out.status = normalizedStatus;
    }
  }

  if (locale !== undefined) {
    out.locale = (cleanStr(locale) || 'en').slice(0, 20);
  }

  if (source !== undefined) {
    out.source = (cleanStr(source) || 'website_demo_form').slice(0, 50);
  }

  if (adminNotes !== undefined) {
    out.admin_notes = cleanStr(adminNotes) || null;
  }

  if (assignedTo !== undefined) {
    out.assigned_to = cleanStr(assignedTo).slice(0, 120) || null;
  }

  if (Object.keys(errors).length > 0) {
    throw new HttpError(400, Object.values(errors)[0], errors);
  }

  return out;
}

export async function createWebsiteLead(payload, { source = 'website_demo_form', createdBy = null } = {}) {
  await ensureWebsiteLeadTable();
  const data = validateAndNormalizePayload(payload, { isUpdate: false });
  const now = new Date();

  const created = await WebsiteLead.create({
    ...data,
    status: data.status || 'new',
    source: data.source || source,
    created_by: createdBy,
    updated_by: createdBy,
    created_at: now,
    updated_at: now,
  });

  const serialized = serializeWebsiteLead(created);
  setImmediate(async () => {
    try {
      const admins = await User.findAll({
        where: { userRole: { [Op.in]: ['admin', 'super_admin'] }, is_active: true, is_deleted: false },
        attributes: ['userId'],
        limit: 25,
      });
      await Promise.all(admins.map((a) => emitNotification({
        recipientId: a.userId,
        actorId: createdBy || null,
        type: 'website_lead',
        title: `New Website Enquiry: ${serialized.name || serialized.email || 'Lead'}`,
        message: serialized.message || `New demo/contact lead from ${serialized.city || 'website'}.`,
        data: {
          leadId: serialized.id,
          target: 'website_lead',
          targetRole: 'admin',
        },
        sendPush: true,
      })));
    } catch (_) {}
  });
  return serialized;
}

export async function listWebsiteLeads({ page = 1, limit = 25, status = 'all', search = '' } = {}) {
  await ensureWebsiteLeadTable();

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));
  const offset = (safePage - 1) * safeLimit;

  const where = { is_deleted: false };

  const normalizedStatus = cleanStr(status).toLowerCase();
  if (normalizedStatus && normalizedStatus !== 'all') {
    if (!WEBSITE_LEAD_STATUSES.includes(normalizedStatus)) {
      throw new HttpError(400, `Invalid status filter. Allowed: ${WEBSITE_LEAD_STATUSES.join(', ')}`);
    }
    where.status = normalizedStatus;
  }

  const queryText = cleanStr(search);
  if (queryText) {
    const likePattern = `%${queryText}%`;
    where[Op.or] = [
      { full_name: { [Op.like]: likePattern } },
      { phone: { [Op.like]: likePattern } },
      { email: { [Op.like]: likePattern } },
      { city: { [Op.like]: likePattern } },
      { organization: { [Op.like]: likePattern } },
      { requirement: { [Op.like]: likePattern } },
      { message: { [Op.like]: likePattern } },
    ];
  }

  const [{ count, rows }, groupedCounts] = await Promise.all([
    WebsiteLead.findAndCountAll({
      where,
      order: [
        ['created_at', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: safeLimit,
      offset,
    }),
    WebsiteLead.findAll({
      where: { is_deleted: false },
      attributes: ['status', [fn('COUNT', col('id')), 'count']],
      group: ['status'],
      raw: true,
    }),
  ]);

  const summary = {
    total: 0,
    new: 0,
    contacted: 0,
    demo_scheduled: 0,
    qualified: 0,
    converted: 0,
    closed: 0,
  };

  for (const row of groupedCounts) {
    const c = Number(row.count || 0);
    summary.total += c;
    if (row.status && Object.prototype.hasOwnProperty.call(summary, row.status)) {
      summary[row.status] = c;
    }
  }

  return {
    items: rows.map(serializeWebsiteLead),
    summary,
    pagination: {
      total: Number(count || 0),
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(Number(count || 0) / safeLimit)),
    },
  };
}

export async function getWebsiteLeadById(id) {
  await ensureWebsiteLeadTable();
  const leadId = Number(id);
  if (!Number.isFinite(leadId) || leadId <= 0) {
    throw new HttpError(400, 'Invalid website lead ID.');
  }

  const lead = await WebsiteLead.findOne({
    where: { id: leadId, is_deleted: false },
  });

  if (!lead) {
    throw new HttpError(404, 'Website lead not found.');
  }

  return serializeWebsiteLead(lead);
}

export async function updateWebsiteLead(id, payload, { updatedBy = null } = {}) {
  await ensureWebsiteLeadTable();
  const leadId = Number(id);
  if (!Number.isFinite(leadId) || leadId <= 0) {
    throw new HttpError(400, 'Invalid website lead ID.');
  }

  const existing = await WebsiteLead.findOne({
    where: { id: leadId, is_deleted: false },
  });

  if (!existing) {
    throw new HttpError(404, 'Website lead not found.');
  }

  const updates = validateAndNormalizePayload(payload, { isUpdate: true });
  if (Object.keys(updates).length === 0) {
    throw new HttpError(400, 'No valid fields provided to update.');
  }

  updates.updated_by = updatedBy;
  updates.updated_at = new Date();

  await existing.update(updates);
  return serializeWebsiteLead(existing);
}

export async function updateWebsiteLeadStatus(id, status, { adminNotes, updatedBy = null } = {}) {
  const payload = { status };
  if (adminNotes !== undefined) payload.adminNotes = adminNotes;
  return updateWebsiteLead(id, payload, { updatedBy });
}

export async function deleteWebsiteLead(id, { hard = false, updatedBy = null } = {}) {
  await ensureWebsiteLeadTable();
  const leadId = Number(id);
  if (!Number.isFinite(leadId) || leadId <= 0) {
    throw new HttpError(400, 'Invalid website lead ID.');
  }

  const existing = await WebsiteLead.findOne({
    where: { id: leadId, is_deleted: false },
  });

  if (!existing) {
    throw new HttpError(404, 'Website lead not found.');
  }

  if (hard) {
    await existing.destroy();
  } else {
    await existing.update({
      is_deleted: true,
      updated_by: updatedBy,
      updated_at: new Date(),
    });
  }

  return { id: leadId, deleted: true };
}
