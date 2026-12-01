import test from 'node:test';
import assert from 'node:assert/strict';
import sequelize from '../src/config/db.js';
import User from '../src/modules/user/user.model.js';
import ServiceCategory from '../src/modules/service_category/service_category.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';
import ProviderDocument from '../src/modules/service_provider_profile/provider_document.model.js';
import * as providerProfileService from '../src/modules/service_provider_profile/service_provider_profile.service.js';
import * as listingService from '../src/modules/service_listing/service_listing.service.js';
import ServiceListing from '../src/modules/service_listing/service_listing.model.js';

test('Provider 2-Layer KYC Gate: offline notSubmitted default, online 403 gate, atomic admin approve, and unlimited services', async (t) => {
  const ts = Date.now();
  let testUser;
  let adminUser;
  let testCategory;
  let profile;

  t.after(async () => {
    try {
      const userIds = [testUser?.userId, adminUser?.userId].filter(Boolean);
      if (profile) {
        await ServiceListing.destroy({ where: { provider_id: profile.id }, force: true });
        await ProviderDocument.destroy({ where: { provider_id: profile.id }, force: true });
        await ServiceProviderProfile.destroy({ where: { id: profile.id }, force: true });
      }
      if (userIds.length > 0) {
        await sequelize.query(`DELETE FROM notifications WHERE user_id IN (?) OR created_by IN (?)`, {
          replacements: [userIds, userIds],
        });
        await sequelize.query(`DELETE FROM audit_logs WHERE actor_id IN (?)`, {
          replacements: [userIds],
        });
      }
      if (testCategory) {
        await ServiceCategory.destroy({ where: { serviceCategoryId: testCategory.serviceCategoryId }, force: true });
      }
      if (testUser) {
        await User.destroy({ where: { userId: testUser.userId }, force: true });
      }
      if (adminUser) {
        await User.destroy({ where: { userId: adminUser.userId }, force: true });
      }
    } finally {
      await sequelize.close();
    }
  });

  testUser = await User.create({
    userName: `ProviderGate_${ts}`,
    email: `provider_gate_${ts}@smartgali.test`,
    userRole: 'service_provider',
    is_active: true,
    status: 'active',
  });

  adminUser = await User.create({
    userName: `AdminGate_${ts}`,
    email: `admin_gate_${ts}@smartgali.test`,
    userRole: 'admin',
    is_active: true,
    status: 'active',
  });

  testCategory = await ServiceCategory.create({
    serviceCategoryName: `GateTestCat_${ts}`,
    kyc_configured: true,
    is_active: true,
  });

  // 1. Fresh stub starts offline & notSubmitted (never pre-verified or auto-online)
  profile = await providerProfileService.getOrCreateProviderProfile(testUser.userId);
  assert.equal(Boolean(profile.is_verified), false);
  assert.equal(Boolean(profile.is_online), false);
  assert.equal(profile.verification_status, 'notSubmitted');

  // 2. Unverified provider cannot force is_online = true
  await assert.rejects(
    async () => {
      await providerProfileService.updateMyProfile(testUser.userId, { is_online: true });
    },
    (err) => {
      assert.equal(err.statusCode, 403);
      assert.equal(err.errorCode, 'KYC_VERIFICATION_REQUIRED');
      return true;
    }
  );

  // 3. Assign configured category with 0 Layer-2 docs; Layer-1 (GOV_ID + PAN) must still keep is_kyc_complete = false
  await profile.update({ service_category_id: testCategory.serviceCategoryId });
  const reqSummaryBefore = await providerProfileService.getRequiredDocuments(testUser.userId);
  assert.equal(reqSummaryBefore.summary.common_mandatory, 2);
  assert.equal(reqSummaryBefore.summary.common_satisfied, 0);
  assert.equal(reqSummaryBefore.summary.is_kyc_complete, false);

  // 4. Attempting admin approve with missing docs still fails 400
  await assert.rejects(
    async () => {
      await providerProfileService.verifyProfile(
        profile.id,
        { is_verified: true, verification_status: 'verified' },
        adminUser.userId
      );
    },
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.equal(err.errorCode, 'MANDATORY_DOCUMENTS_MISSING');
      return true;
    }
  );

  // 5. Upload both Layer-1 mandatory docs as 'under_review', then Admin Approve atomically verifies docs & approves profile
  await ProviderDocument.create({
    provider_id: profile.id,
    user_id: testUser.userId,
    document_type: 'identity_proof',
    doc_code: 'PROVIDER_GOV_ID',
    layer: 'common',
    title: 'Govt ID / Aadhaar',
    document_number: '234567890123',
    file_url: 'https://example.com/aadhaar.jpg',
    status: 'under_review',
  });
  await ProviderDocument.create({
    provider_id: profile.id,
    user_id: testUser.userId,
    document_type: 'identity_proof',
    doc_code: 'PROVIDER_PAN',
    layer: 'common',
    title: 'Owner PAN Card',
    document_number: 'ABCDE1234F',
    file_url: 'https://example.com/pan.jpg',
    status: 'under_review',
  });

  const approved = await providerProfileService.verifyProfile(
    profile.id,
    { is_verified: true, verification_status: 'verified', remarks: 'Approved' },
    adminUser.userId
  );
  assert.equal(Boolean(approved.is_verified), true);
  assert.equal(approved.verification_status, 'verified');

  const reqSummaryAfter = await providerProfileService.getRequiredDocuments(testUser.userId);
  assert.equal(reqSummaryAfter.summary.common_satisfied, 2);
  assert.equal(reqSummaryAfter.summary.is_kyc_complete, true);

  // 6. Verified single provider ID can create unlimited service listings without count/duplicate blocks
  const listing1 = await listingService.createListing(
    { title: 'Tap Repair', price: 199, category_id: testCategory.serviceCategoryId },
    { id: testUser.userId, userRole: 'service_provider' }
  );
  const listing2 = await listingService.createListing(
    { title: 'Pipe Leak Fix', price: 299, category_id: testCategory.serviceCategoryId },
    { id: testUser.userId, userRole: 'service_provider' }
  );
  const listing3 = await listingService.createListing(
    { title: 'Water Motor Install', price: 499, category_id: testCategory.serviceCategoryId },
    { id: testUser.userId, userRole: 'service_provider' }
  );
  assert.ok(listing1.id && listing2.id && listing3.id);
  const myListings = await listingService.getMyListings({ id: testUser.userId });
  assert.equal(myListings.length, 3);
});
