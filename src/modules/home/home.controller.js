import { successResponse } from '../../utils/response.js';
import * as homeService from './home.service.js';

export const getOverview = async (req, res, next) => {
  try {
    const overview = await homeService.getSuperHomeOverview({
      user: req.user || null,
      query: req.query || {},
    });
    return successResponse(res, 200, 'Super home overview fetched successfully', overview);
  } catch (error) {
    next(error);
  }
};

export const unifiedSearch = async (req, res, next) => {
  try {
    const results = await homeService.searchSuperHome({
      user: req.user || null,
      query: req.query || {},
    });
    return successResponse(res, 200, 'Unified super search fetched successfully', results);
  } catch (error) {
    next(error);
  }
};
