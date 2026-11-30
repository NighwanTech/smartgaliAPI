import express from 'express';
import { optionalAuthenticate } from '../../middleware/auth.middleware.js';
import * as homeController from './home.controller.js';

const router = express.Router();

router.get('/overview', optionalAuthenticate, homeController.getOverview);
router.get('/search', optionalAuthenticate, homeController.unifiedSearch);

export default router;
