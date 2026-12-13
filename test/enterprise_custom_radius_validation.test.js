import test from 'node:test';
import assert from 'node:assert/strict';

import * as listingValidation from '../src/modules/service_listing/service_listing.validation.js';
import * as providerProfileValidation from '../src/modules/service_provider_profile/service_provider_profile.validation.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';
import BusinessCoverageArea from '../src/modules/business_profile/business_coverage_area.model.js';
import ServiceCoverageArea from '../src/modules/service_listing/service_coverage_area.model.js';
import {
  evaluateBusinessMatch,
} from '../src/modules/business_profile/business_coverage.service.js';

test('Enterprise Unrestricted Custom KM Radius Validation & Coverage Evaluation', async (t) => {
  await t.test('Service listing schemas accept custom radius values above 150 km (e.g. 2500 km)', () => {
    const payload = {
      title: 'Pan-India Consulting Service',
      category_id: 1,
      coverage_scope: 'PUBLIC',
      coverage_areas: [
        {
          coverage_method: 'RADIUS',
          origin_latitude: 25.5941,
          origin_longitude: 85.1376,
          resolved_radius_km: 2500,
          custom_radius_km: 2500,
          radius_km: 2500,
        },
      ],
    };

    const createResult = listingValidation.createListingSchema.validate(payload);
    assert.equal(createResult.error, undefined);
    assert.equal(createResult.value.coverage_areas[0].custom_radius_km, 2500);
    assert.equal(createResult.value.coverage_areas[0].resolved_radius_km, 2500);

    const updateResult = listingValidation.updateListingSchema.validate({
      coverage_areas: payload.coverage_areas,
    });
    assert.equal(updateResult.error, undefined);

    const invalidResult = listingValidation.coverageAreaItemSchema.validate({
      coverage_method: 'RADIUS',
      custom_radius_km: 0.2,
    });
    assert.ok(invalidResult.error, 'Radius below 0.5 km must still be rejected');
  });

  await t.test('Provider profile service area schema accepts unrestricted radius (> 150 km)', () => {
    const res = providerProfileValidation.updateServiceAreaSchema.validate({
      radiusKm: 2500,
      radius_km: 2500,
      resolved_radius_km: 2500,
      custom_radius_km: 2500,
    });
    assert.equal(res.error, undefined);
    assert.equal(res.value.custom_radius_km, 2500);
    assert.equal(res.value.radiusKm, 2500);

    const invalid = providerProfileValidation.updateServiceAreaSchema.validate({
      custom_radius_km: 0.1,
    });
    assert.ok(invalid.error, 'Custom radius < 0.5 km must still be rejected');
  });

  await t.test('Business & Service Sequelize radius columns support DECIMAL(10, 2)', () => {
    const bpType = BusinessProfile.rawAttributes.default_radius_km.type;
    const bcaType = BusinessCoverageArea.rawAttributes.resolved_radius_km.type;
    const scaType = ServiceCoverageArea.rawAttributes.resolved_radius_km.type;

    assert.equal(bpType.options.precision, 10);
    assert.equal(bpType.options.scale, 2);
    assert.equal(bcaType.options.precision, 10);
    assert.equal(bcaType.options.scale, 2);
    assert.equal(scaType.options.precision, 10);
    assert.equal(scaType.options.scale, 2);
  });

  await t.test('Business coverage evaluator matches large custom radius (>150 km) accurately', () => {
    const patnaOrigin = { latitude: 25.5941, longitude: 85.1376 };
    const delhiPin = { latitude: 28.6139, longitude: 77.2090 }; // ~850+ km from Patna

    const panIndiaShop = {
      id: 901,
      businessName: 'Bharat Wholesale Depot',
      coverage_scope: 'PUBLIC',
      latitude: patnaOrigin.latitude,
      longitude: patnaOrigin.longitude,
      default_radius_km: 2500,
    };

    const areas = [
      {
        id: 1,
        coverage_scope: 'PUBLIC',
        coverage_method: 'RADIUS',
        origin_latitude: patnaOrigin.latitude,
        origin_longitude: patnaOrigin.longitude,
        resolved_radius_km: 2500,
        is_active: true,
        is_deleted: false,
      },
    ];

    const match = evaluateBusinessMatch(panIndiaShop, areas, [], {
      hasLocationFilter: true,
      latitude: delhiPin.latitude,
      longitude: delhiPin.longitude,
      radius_km: 2500,
    });
    assert.equal(match.matched, true);
    assert.equal(match.matched_by, 'RADIUS');
    assert.ok(match.distance_km > 800 && match.distance_km < 1000);
  });
});
