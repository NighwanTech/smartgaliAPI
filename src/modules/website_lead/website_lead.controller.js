import { successResponse, errorResponse } from '../../utils/response.js';
import * as websiteLeadService from './website_lead.service.js';

export const createPublicLead = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || null;
    const created = await websiteLeadService.createWebsiteLead(req.body || {}, {
      source: req.body?.source || 'website_demo_form',
      createdBy: userId,
    });
    return successResponse(res, 201, 'Demo request submitted successfully', created);
  } catch (err) {
    console.error('createPublicLead error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to submit demo request', err.errors || null);
  }
};

export const createAdminLead = async (req, res) => {
  try {
    const adminId = req.user?.id || req.user?.userId || null;
    const created = await websiteLeadService.createWebsiteLead(req.body || {}, {
      source: req.body?.source || 'admin_manual',
      createdBy: adminId,
    });
    return successResponse(res, 201, 'Website lead created successfully', created);
  } catch (err) {
    console.error('createAdminLead error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to create website lead', err.errors || null);
  }
};

export const listLeads = async (req, res) => {
  try {
    const { page, limit, status, search, q } = req.query;
    const result = await websiteLeadService.listWebsiteLeads({
      page,
      limit,
      status,
      search: search ?? q ?? '',
    });
    return successResponse(
      res,
      200,
      'Website leads fetched successfully',
      { items: result.items, summary: result.summary },
      result.pagination
    );
  } catch (err) {
    console.error('listLeads error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to fetch website leads', err.errors || null);
  }
};

export const getLeadById = async (req, res) => {
  try {
    const lead = await websiteLeadService.getWebsiteLeadById(req.params.id);
    return successResponse(res, 200, 'Website lead fetched successfully', lead);
  } catch (err) {
    console.error('getLeadById error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to fetch website lead', err.errors || null);
  }
};

export const updateLead = async (req, res) => {
  try {
    const adminId = req.user?.id || req.user?.userId || null;
    const updated = await websiteLeadService.updateWebsiteLead(req.params.id, req.body || {}, {
      updatedBy: adminId,
    });
    return successResponse(res, 200, 'Website lead updated successfully', updated);
  } catch (err) {
    console.error('updateLead error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to update website lead', err.errors || null);
  }
};

export const updateLeadStatus = async (req, res) => {
  try {
    const adminId = req.user?.id || req.user?.userId || null;
    const updated = await websiteLeadService.updateWebsiteLeadStatus(
      req.params.id,
      req.body?.status,
      {
        adminNotes: req.body?.adminNotes ?? req.body?.admin_notes,
        updatedBy: adminId,
      }
    );
    return successResponse(res, 200, 'Website lead status updated successfully', updated);
  } catch (err) {
    console.error('updateLeadStatus error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to update website lead status', err.errors || null);
  }
};

export const deleteLead = async (req, res) => {
  try {
    const adminId = req.user?.id || req.user?.userId || null;
    const hard = String(req.query?.hard || '').toLowerCase() === 'true';
    const result = await websiteLeadService.deleteWebsiteLead(req.params.id, {
      hard,
      updatedBy: adminId,
    });
    return successResponse(res, 200, 'Website lead deleted successfully', result);
  } catch (err) {
    console.error('deleteLead error:', err);
    return errorResponse(res, err.statusCode || 500, err.message || 'Failed to delete website lead', err.errors || null);
  }
};
