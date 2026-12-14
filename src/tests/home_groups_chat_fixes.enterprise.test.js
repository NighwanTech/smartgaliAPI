import test from 'node:test';
import assert from 'node:assert/strict';

import { toPublicServiceListing, toPublicProviderProfile } from '../modules/service_listing/service_listing.projection.js';
import { resolveOneToOneTarget } from '../modules/chat/chat.service.js';
import ServiceProviderProfile from '../modules/service_provider_profile/service_provider_profile.model.js';
import ServiceListing from '../modules/service_listing/service_listing.model.js';
import User from '../modules/user/user.model.js';
import Community from '../modules/community/community.model.js';
import CommunityMember from '../modules/communityMember/communityMember.model.js';
import { getAllCommunities } from '../modules/community/community.service.js';
import { resolveCoordinatesContext } from '../modules/business_profile/business_coverage.service.js';
import { Locality, City, State, District, Pincode, LocalityPincode } from '../modules/location_master/location_master.models.js';
import SocietyProfile from '../modules/society_profile/society_profile.model.js';
import { getAllProfiles as getAllSocieties } from '../modules/society_profile/society_profile.service.js';
import { Op } from 'sequelize';

test('toPublicServiceListing & toPublicProviderProfile expose provider.user_id for direct chat while preserving PII shield', () => {
  const listing = {
    id: 590,
    title: 'plumper repair Man',
    price: 399,
    provider_id: 14,
    provider: {
      id: 14,
      user_id: 391,
      business_name: 'pawan kumar',
      user: { userId: 391, userName: 'pawan_pro' },
      aadhaar_number: 'SECRET-AADHAAR',
      pan_number: 'SECRET-PAN',
    },
  };

  const projected = toPublicServiceListing(listing);
  assert.equal(projected.provider_user_id, 391);
  assert.equal(projected.provider.id, 14);
  assert.equal(projected.provider.user_id, 391);
  assert.equal(projected.provider.aadhaar_number, undefined);
  assert.equal(projected.provider.pan_number, undefined);

  const profProjected = toPublicProviderProfile({
    id: 14,
    user_id: 391,
    business_name: 'pawan kumar',
  });
  assert.equal(profProjected.user_id, 391);
});

test('resolveOneToOneTarget resolves providerId and listingId to active provider userId', async (t) => {
  const origProvFindOne = ServiceProviderProfile.findOne;
  const origListingFindOne = ServiceListing.findOne;
  const origUserFindOne = User.findOne;

  ServiceProviderProfile.findOne = async () => ({ id: 14, user_id: 391 });
  ServiceListing.findOne = async () => ({ id: 590, provider: { id: 14, user_id: 391 } });
  User.findOne = async ({ where }) => (where.userId === 391 ? { userId: 391 } : null);

  t.after(() => {
    ServiceProviderProfile.findOne = origProvFindOne;
    ServiceListing.findOne = origListingFindOne;
    User.findOne = origUserFindOne;
  });

  const viaProvider = await resolveOneToOneTarget({ providerId: 14 });
  assert.equal(viaProvider, 391);

  const viaListing = await resolveOneToOneTarget({ listingId: 590 });
  assert.equal(viaListing, 391);
});

test('getAllCommunities excludes strangers private groups by default while keeping joined private groups for viewerUserId', async (t) => {
  let capturedGuestWhere = null;
  let capturedMemberWhere = null;
  const origFindAndCountAll = Community.findAndCountAll;
  const origMemberFindAll = CommunityMember.findAll;

  CommunityMember.findAll = async () => [{ community_id: 68 }];
  Community.findAndCountAll = async (opts) => {
    if (!capturedGuestWhere) {
      capturedGuestWhere = opts.where;
    } else {
      capturedMemberWhere = opts.where;
    }
    return { rows: [], count: 24 };
  };

  t.after(() => {
    Community.findAndCountAll = origFindAndCountAll;
    CommunityMember.findAll = origMemberFindAll;
  });

  // 1. Unauthenticated / user with no viewerUserId -> strictly is_private: false (excludes 17 private groups)
  const guestRes = await getAllCommunities({ onlyDiscoverable: true, limit: 6, page: 1 });
  assert.equal(guestRes.total, 24);
  assert.equal(capturedGuestWhere.is_private, false);

  // 2. Authenticated viewer -> public OR joined private group IDs
  await getAllCommunities({ viewerUserId: 9662, onlyDiscoverable: true, limit: 6, page: 1 });
  assert.ok(Array.isArray(capturedMemberWhere[Op.and]));
  const orCond = capturedMemberWhere[Op.and][0][Op.or];
  assert.deepEqual(orCond[0], { is_private: false });
  assert.deepEqual(orCond[1], { communityId: { [Op.in]: [68] } });
});

test('resolveCoordinatesContext enforces tight 3.5km locality radius and avoids forcing distant/city default pincodes', async (t) => {
  const origLocFindAll = Locality.findAll;
  const origCityFindAll = City.findAll;
  const origSocFindAll = SocietyProfile.findAll;
  const origLpFindOne = LocalityPincode.findOne;
  const origPinFindOne = Pincode.findOne;
  const origStateFindByPk = State.findByPk;
  const origDistFindByPk = District.findByPk;

  Locality.findAll = async () => [
    { id: 10, city_id: 1, name: 'Khagaul', latitude: 25.5786, longitude: 85.0464 },
  ];
  City.findAll = async () => [
    { id: 1, state_id: 1, district_id: 1, name: 'Patna', latitude: 25.5941, longitude: 85.1376 },
  ];
  SocietyProfile.findAll = async () => [];
  LocalityPincode.findOne = async () => ({ pincode_id: 9 });
  Pincode.findOne = async () => ({ id: 9, pincode: '801105', state_id: 1, district_id: 1 });
  State.findByPk = async () => ({ id: 1, name: 'Bihar' });
  District.findByPk = async () => ({ id: 1, district_name_english: 'Patna' });

  t.after(() => {
    Locality.findAll = origLocFindAll;
    City.findAll = origCityFindAll;
    SocietyProfile.findAll = origSocFindAll;
    LocalityPincode.findOne = origLpFindOne;
    Pincode.findOne = origPinFindOne;
    State.findByPk = origStateFindByPk;
    District.findByPk = origDistFindByPk;
  });

  // 1. User ~10km away (e.g. Hajipur across Ganga) MUST NOT snap into Khagaul or force Patna default pincode
  const farRes = await resolveCoordinatesContext(25.6880, 85.2100);
  assert.equal(farRes.locality_id, null);
  assert.equal(farRes.locality_name, null);
  assert.equal(farRes.pincode, null);

  // 2. User right inside Khagaul (<= 3.5km) snaps cleanly with exact locality & pincode
  const nearRes = await resolveCoordinatesContext(25.5800, 85.0480);
  assert.equal(nearRes.locality_id, 10);
  assert.equal(nearRes.locality_name, 'Khagaul');
  assert.equal(nearRes.pincode, '801105');
});

test('getAllSocieties prioritizes real same-city nearest societies over synthetic PRD/test entries when geo passed', async (t) => {
  const origFindAll = SocietyProfile.findAll;
  SocietyProfile.findAll = async () => [
    { id: 100, society_name: 'PRD Test Heights', address: 'Sector 62, Noida', latitude: 28.62, longitude: 77.36 },
    { id: 99, society_name: 'Ashiana Elegance 1797074126950', address: 'Bailey Road, Patna', latitude: 25.61, longitude: 85.09 },
    { id: 50, society_name: 'Maa Bhagwati Enclave', address: 'Khagaul, Patna', latitude: 25.579, longitude: 85.047 },
  ];
  t.after(() => {
    SocietyProfile.findAll = origFindAll;
  });

  const res = await getAllSocieties({ lat: 25.5786, lng: 85.0464, city: 'Patna', limit: 10 });
  assert.equal(res.data[0].society_name, 'Maa Bhagwati Enclave');
  assert.equal(res.data[2].society_name, 'PRD Test Heights');
});
