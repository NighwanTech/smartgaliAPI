import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import env from '../src/config/env.js';
import User from '../src/modules/user/user.model.js';
import ServiceCategory from '../src/modules/service_category/service_category.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';
import ServiceListing from '../src/modules/service_listing/service_listing.model.js';
import ServiceCoverageArea from '../src/modules/service_listing/service_coverage_area.model.js';
import ServiceBooking from '../src/modules/service_booking/service_booking.model.js';
import ServiceBookingTimeline from '../src/modules/service_booking/service_booking_timeline.model.js';

test('Provider Booking Tenant Isolation, Auto-Accept Behavior & Real-Time DB Sync', async (t) => {
  let server = null;
  let baseUrl = '';
  const createdUsers = [];
  const createdProfiles = [];
  const createdCategories = [];
  const createdListings = [];
  const createdBookingIds = [];

  let providerAUser = null;
  let providerBUser = null;
  let residentUser = null;
  let providerAProfileId = null;
  let providerBProfileId = null;
  let providerAToken = '';
  let providerBToken = '';
  let residentToken = '';
  let categoryId = null;
  let listingAId = null;
  let listingBId = null;
  let bookingOnAId = null;
  let bookingOnAAutoConfirmedId = null;
  let bookingByAOnBId = null;

  const request = async (path, options = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      body: options.body ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = text;
    }
    return { status: res.status, ok: res.ok, data };
  };

  t.after(async () => {
    try {
      if (createdBookingIds.length > 0) {
        await ServiceBookingTimeline.destroy({ where: { booking_id: createdBookingIds }, force: true });
        await ServiceBooking.destroy({ where: { id: createdBookingIds }, force: true });
      }
      if (createdListings.length > 0) {
        await ServiceCoverageArea.destroy({ where: { service_id: createdListings }, force: true });
        await ServiceListing.destroy({ where: { id: createdListings }, force: true });
      }
      if (createdProfiles.length > 0) {
        await ServiceProviderProfile.destroy({ where: { id: createdProfiles }, force: true });
      }
      if (createdCategories.length > 0) {
        await ServiceCategory.destroy({ where: { serviceCategoryId: createdCategories }, force: true });
      }
      if (createdUsers.length > 0) {
        await User.destroy({ where: { userId: createdUsers }, force: true });
      }
    } catch (_) {}

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test('Bootstrap two isolated providers, resident, and listings', async () => {
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

    const ts = Date.now();
    const suffix = String(ts).slice(-8);
    providerAUser = await User.create({
      userName: `ProvA_${ts}`,
      email: `prova_${ts}@smartgali.test`,
      phone: `91${suffix}`,
      userRole: 'service_provider',
      is_active: true,
      status: 'active',
    });
    providerBUser = await User.create({
      userName: `ProvB_${ts}`,
      email: `provb_${ts}@smartgali.test`,
      phone: `92${suffix}`,
      userRole: 'service_provider',
      is_active: true,
      status: 'active',
    });
    residentUser = await User.create({
      userName: `Res_${ts}`,
      email: `res_${ts}@smartgali.test`,
      phone: `93${suffix}`,
      userRole: 'resident',
      is_active: true,
      status: 'active',
    });
    createdUsers.push(providerAUser.userId, providerBUser.userId, residentUser.userId);

    providerAToken = jwt.sign({ id: providerAUser.userId, userRole: 'service_provider' }, env.jwt.secret, { expiresIn: '1h' });
    providerBToken = jwt.sign({ id: providerBUser.userId, userRole: 'service_provider' }, env.jwt.secret, { expiresIn: '1h' });
    residentToken = jwt.sign({ id: residentUser.userId, userRole: 'resident' }, env.jwt.secret, { expiresIn: '1h' });

    const cat = await ServiceCategory.create({
      serviceCategoryName: `BookingIsoCat_${ts}`,
      is_active: true,
    });
    categoryId = cat.serviceCategoryId;
    createdCategories.push(categoryId);

    const meA = await request('/service-provider-profile/me', {
      headers: { Authorization: `Bearer ${providerAToken}` },
    });
    const meB = await request('/service-provider-profile/me', {
      headers: { Authorization: `Bearer ${providerBToken}` },
    });
    assert.equal(meA.status, 200);
    assert.equal(meB.status, 200);
    providerAProfileId = meA.data.data.id;
    providerBProfileId = meB.data.data.id;
    createdProfiles.push(providerAProfileId, providerBProfileId);

    await ServiceProviderProfile.update(
      { is_verified: true, verification_status: 'verified', auto_accept_bookings: false },
      { where: { id: [providerAProfileId, providerBProfileId] } },
    );

    const createListing = async (token, title) => {
      const res = await request('/service-listing', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: {
          title,
          description: 'End-to-end provider booking sync test listing.',
          price: 599,
          duration: '60 mins',
          category_id: categoryId,
          coverage_scope: 'PUBLIC',
          coverage_areas: [
            {
              coverage_scope: 'PUBLIC',
              coverage_method: 'RADIUS',
              area_name: 'Khagaul Test Zone',
              origin_address: 'Khagaul, Patna 801105',
              origin_latitude: 25.5812,
              origin_longitude: 85.0556,
              resolved_radius_km: 15,
            },
          ],
        },
      });
      assert.equal(res.status, 201, `Failed listing create: ${JSON.stringify(res.data)}`);
      const id = res.data.data.id;
      createdListings.push(id);
      await ServiceListing.update({ moderation_status: 'approved', is_available: true }, { where: { id } });
      return id;
    };

    listingAId = await createListing(providerAToken, `Service A ${ts}`);
    listingBId = await createListing(providerBToken, `Service B ${ts}`);
  });

  await t.test('Manual-accept creates requested booking, while auto-accept creates confirmed booking, strictly isolated per provider', async () => {
    const slotDate1 = new Date(Date.now() + 2 * 86400000).toISOString();
    const slotDate2 = new Date(Date.now() + 3 * 86400000).toISOString();

    // 1. Resident books Provider A while auto_accept_bookings = false -> should be 'requested'
    const bookARes = await request('/service-booking', {
      method: 'POST',
      headers: { Authorization: `Bearer ${residentToken}` },
      body: {
        listing_id: listingAId,
        scheduled_at: slotDate1,
        time_slot: '09:00 AM - 10:00 AM',
        service_address: 'Flat 101, Khagaul, Patna - 801105',
        latitude: 25.5815,
        longitude: 85.0558,
        locality: 'Khagaul',
        city: 'Patna',
        pincode: '801105',
        amount: 599,
      },
    });
    assert.equal(bookARes.status, 201, `bookARes failed: ${JSON.stringify(bookARes.data)}`);
    bookingOnAId = bookARes.data.data.id;
    createdBookingIds.push(bookingOnAId);
    assert.equal(bookARes.data.data.status, 'requested');

    // 2. Provider A as a customer books Provider B -> must NOT leak into Provider A's provider bookings queue
    const bookByAOnBRes = await request('/service-booking', {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerAToken}` },
      body: {
        listing_id: listingBId,
        scheduled_at: slotDate1,
        time_slot: '11:00 AM - 12:00 PM',
        service_address: 'Flat 202, Khagaul, Patna - 801105',
        latitude: 25.5815,
        longitude: 85.0558,
        locality: 'Khagaul',
        city: 'Patna',
        pincode: '801105',
        amount: 599,
      },
    });
    assert.equal(bookByAOnBRes.status, 201);
    bookingByAOnBId = bookByAOnBRes.data.data.id;
    createdBookingIds.push(bookingByAOnBId);

    // 3. Enable auto_accept_bookings on Provider A and place second booking -> status = 'confirmed'
    const prefRes = await request('/service-provider-profile/me/operational-preferences', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${providerAToken}` },
      body: { auto_accept_bookings: true },
    });
    assert.equal(prefRes.status, 200);
    assert.equal(prefRes.data.data.auto_accept_bookings, true);

    const bookAAutoRes = await request('/service-booking', {
      method: 'POST',
      headers: { Authorization: `Bearer ${residentToken}` },
      body: {
        listing_id: listingAId,
        scheduled_at: slotDate2,
        time_slot: '02:00 PM - 03:00 PM',
        service_address: 'Flat 303, Khagaul, Patna - 801105',
        latitude: 25.5815,
        longitude: 85.0558,
        locality: 'Khagaul',
        city: 'Patna',
        pincode: '801105',
        amount: 599,
      },
    });
    assert.equal(bookAAutoRes.status, 201);
    bookingOnAAutoConfirmedId = bookAAutoRes.data.data.id;
    createdBookingIds.push(bookingOnAAutoConfirmedId);
    assert.equal(bookAAutoRes.data.data.status, 'confirmed');

    // 4. Fetch Provider A bookings -> strictly A's 2 jobs, newest first, NOT Provider B's booking
    const listARes = await request('/service-booking/provider/bookings', {
      headers: { Authorization: `Bearer ${providerAToken}` },
    });
    assert.equal(listARes.status, 200);
    const listAIds = listARes.data.data.map((b) => b.id);
    assert.deepEqual(listAIds, [bookingOnAAutoConfirmedId, bookingOnAId]);
    assert.ok(!listAIds.includes(bookingByAOnBId), 'Provider B booking must never appear in Provider A queue');

    // 5. Fetch Provider A requests -> only 'requested' booking with privacy masking before accept
    const reqARes = await request('/service-booking/provider/requests', {
      headers: { Authorization: `Bearer ${providerAToken}` },
    });
    assert.equal(reqARes.status, 200);
    assert.equal(reqARes.data.data.length, 1);
    assert.equal(reqARes.data.data[0].id, bookingOnAId);
    assert.equal(reqARes.data.data[0].doorstep_pin, null);
    assert.ok(!String(reqARes.data.data[0].service_address).includes('Flat 101'));

    // 6. Cross-provider transition authorization must fail with 403
    const crossAccept = await request(`/service-booking/${bookingByAOnBId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerAToken}` },
    });
    assert.equal(crossAccept.status, 403);

    // 7. Provider A accepts their own requested booking
    const ownAccept = await request(`/service-booking/${bookingOnAId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerAToken}` },
    });
    assert.equal(ownAccept.status, 200);
    assert.equal(ownAccept.data.data.status, 'accepted');
  });
});
