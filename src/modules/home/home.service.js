import { Op } from 'sequelize';
import User from '../user/user.model.js';
import UserProfile from '../userProfile/userProfile.model.js';
import AdBanner from '../ad_banner/ad_banner.model.js';
import BusinessProfile from '../business_profile/business_profile.model.js';
import BusinessProduct from '../business_product/business_product.model.js';
import BusinessOrder from '../business_order/business_order.model.js';
import BusinessOffer from '../business_offer/business_offer.model.js';
import ServiceProviderProfile from '../service_provider_profile/service_provider_profile.model.js';
import ServiceListing from '../service_listing/service_listing.model.js';
import ServiceBooking from '../service_booking/service_booking.model.js';
import Notification from '../notification/notification.model.js';
import { getUnreadCount } from '../notification/notification.service.js';
import SocietyComplaint from '../society_complaint/society_complaint.model.js';
import SocietyProfile from '../society_profile/society_profile.model.js';
import EventParticipant from '../event_participant/event_participant.model.js';
import * as businessCategoryService from '../business_category/business_category.service.js';
import * as businessProfileService from '../business_profile/business_profile.service.js';
import * as businessProductService from '../business_product/business_product.service.js';
import * as serviceCategoryService from '../service_category/service_category.service.js';
import * as serviceListingService from '../service_listing/service_listing.service.js';
import { toPublicServiceListing } from '../service_listing/service_listing.projection.js';
import * as profileService from '../profile/profile.service.js';
import * as societyAnnouncementService from '../society_announcement/society_announcement.service.js';
import * as societyComplaintService from '../society_complaint/society_complaint.service.js';
import * as eventService from '../event/event.service.js';
import * as communityService from '../community/community.service.js';
import Post from '../post/post.model.js';
import Community from '../community/community.model.js';
import { serializePost } from '../post/post.service.js';
import { getHomeFeed } from '../feed/feed.service.js';

const ACTIVE_BOOKING_STATUSES = [
  'requested',
  'pending',
  'accepted',
  'confirmed',
  'scheduled',
  'on_the_way',
  'started',
  'in_progress',
];

const ACTIVE_ORDER_STATUSES = [
  'new',
  'accepted',
  'preparing',
  'ready_for_pickup',
  'out_for_delivery',
];

const normalizeRole = (rawRole) => {
  const r = String(rawRole || 'resident').trim().toLowerCase();
  if (r === 'member') return 'resident';
  if (r === 'shopkeeper' || r === 'business_owner') return 'business';
  if (r === 'service_provider') return 'provider';
  if (r === 'society' || r === 'societyadmin') return 'society_admin';
  return r || 'resident';
};

const extractLocationQuery = (query = {}) => {
  const lat = query.lat ?? query.latitude ?? null;
  const lng = query.lng ?? query.longitude ?? null;
  const radius = query.radius ?? query.radius_km ?? null;
  const clean = {};

  if (lat !== null && lat !== '' && !Number.isNaN(Number(lat))) clean.lat = Number(lat);
  if (lng !== null && lng !== '' && !Number.isNaN(Number(lng))) clean.lng = Number(lng);
  if (radius !== null && radius !== '' && !Number.isNaN(Number(radius))) {
    clean.radius = Number(radius);
    clean.radius_km = Number(radius);
  }

  for (const key of [
    'city_id',
    'district_id',
    'state_id',
    'locality_id',
    'pincode_id',
    'society_id',
    'city_name',
    'city',
    'locality_name',
    'locality',
    'pincode',
  ]) {
    const val = query[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      clean[key] = val;
    }
  }
  return clean;
};

const settledValue = (settled, fallback) =>
  settled && settled.status === 'fulfilled' ? settled.value : fallback;

export const loadPublicFeedFallback = async (locQuery = {}, limit = 3) => {
  const safeLimit = Math.max(1, Math.min(10, Number(limit) || 3));
  const include = [
    {
      model: User,
      as: 'author',
      attributes: ['userId', 'userName'],
      include: [{
        model: UserProfile,
        as: 'profile',
        attributes: ['fullName', 'avatarUrl'],
        required: false,
      }],
    },
    {
      model: Community,
      as: 'community',
      attributes: ['communityId', 'communityName', 'cover_image', 'is_private'],
      required: false,
      where: { is_deleted: false, status: 'active' },
    },
  ];
  const baseAttrs = [
    'id', 'user_id', 'community_id', 'content', 'type', 'visibility',
    'media_url', 'is_pinned', 'is_edited', 'comments_disabled',
    'location_name', 'likes_count', 'comments_count', 'shares_count', 'created_at',
  ];

  const locationTokens = [
    locQuery?.locality_name,
    locQuery?.locality,
    locQuery?.city_name,
    locQuery?.city,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 2);

  let rows = [];
  if (locationTokens.length > 0) {
    rows = await Post.findAll({
      attributes: baseAttrs,
      where: {
        is_deleted: false,
        is_active: true,
        visibility: 'public',
        [Op.or]: locationTokens.map((tok) => ({
          location_name: { [Op.like]: `%${tok}%` },
        })),
      },
      include,
      order: [['created_at', 'DESC'], ['id', 'DESC']],
      limit: safeLimit,
    });
  }

  if (rows.length < safeLimit) {
    const existingIds = rows.map((r) => Number(r.id));
    const globalRows = await Post.findAll({
      attributes: baseAttrs,
      where: {
        is_deleted: false,
        is_active: true,
        visibility: 'public',
        ...(existingIds.length > 0 ? { id: { [Op.notIn]: existingIds } } : {}),
      },
      include,
      order: [['created_at', 'DESC'], ['id', 'DESC']],
      limit: safeLimit - rows.length,
    });
    rows = [...rows, ...globalRows];
  }

  return rows.map((post) => {
    const media = post.media_url
      ? [{ id: null, url: post.media_url, type: post.type === 'video' ? 'video' : 'image' }]
      : [];
    return {
      ...serializePost(post, post.author, media, post.community),
      isSaved: false,
      isLikedByMe: false,
    };
  });
};

const loadUserContext = async (userId, tokenUser) => {
  if (!userId) {
    return {
      isAuthenticated: false,
      userId: null,
      fullName: 'Guest',
      userName: 'Guest',
      avatarUrl: null,
      locationName: null,
      primaryRole: 'guest',
      isBusinessOwner: false,
      isServiceProvider: false,
      isSocietyAdmin: false,
      isGlobalAdmin: false,
      businessSummary: null,
      providerSummary: null,
    };
  }

  const [userRes, bizRes, provRes] = await Promise.allSettled([
    User.findOne({
      where: { userId, is_deleted: false },
      attributes: ['userId', 'userName', 'userRole', 'email', 'phone', 'is_verified'],
      include: [
        {
          model: UserProfile,
          as: 'profile',
          attributes: ['fullName', 'avatarUrl', 'locationName', 'isProfileComplete'],
          required: false,
        },
      ],
    }),
    BusinessProfile.findOne({
      where: { userId, is_deleted: false },
      order: [['id', 'DESC']],
    }),
    ServiceProviderProfile.findOne({
      where: { user_id: userId, is_deleted: false },
      order: [['id', 'DESC']],
    }),
  ]);

  const userRow = settledValue(userRes, null);
  const bizRow = settledValue(bizRes, null);
  const provRow = settledValue(provRes, null);

  const primaryRole = normalizeRole(userRow?.userRole || tokenUser?.userRole || 'resident');
  const isGlobalAdmin = primaryRole === 'admin' || primaryRole === 'super_admin' || primaryRole === 'superadmin';

  let businessSummary = null;
  if (bizRow) {
    const [newOrdersRes, activeOrdersRes, productsRes] = await Promise.allSettled([
      BusinessOrder.count({
        where: { business_id: bizRow.id, status: 'new', is_deleted: false },
      }),
      BusinessOrder.count({
        where: {
          business_id: bizRow.id,
          status: { [Op.in]: ACTIVE_ORDER_STATUSES },
          is_deleted: false,
        },
      }),
      BusinessProduct.count({
        where: { business_id: bizRow.id, is_deleted: false, status: 'active' },
      }),
    ]);

    businessSummary = {
      id: Number(bizRow.id),
      businessName: bizRow.businessName || 'My Business',
      category: bizRow.serviceCategory || 'Store',
      verificationStatus: bizRow.verification_status || 'pending',
      isVerified: Boolean(bizRow.is_verified),
      isOpen: Boolean(bizRow.is_open),
      newOrdersCount: Number(settledValue(newOrdersRes, 0)),
      activeOrdersCount: Number(settledValue(activeOrdersRes, 0)),
      productsCount: Number(settledValue(productsRes, 0)),
    };
  }

  let providerSummary = null;
  if (provRow) {
    const [pendingReqRes, activeJobsRes, listingsRes] = await Promise.allSettled([
      ServiceBooking.count({
        where: {
          provider_id: provRow.id,
          status: { [Op.in]: ['requested', 'pending'] },
          is_deleted: false,
        },
      }),
      ServiceBooking.count({
        where: {
          provider_id: provRow.id,
          status: { [Op.in]: ['accepted', 'confirmed', 'scheduled', 'on_the_way', 'started', 'in_progress'] },
          is_deleted: false,
        },
      }),
      ServiceListing.count({
        where: {
          provider_id: provRow.id,
          is_deleted: false,
          is_available: true,
        },
      }),
    ]);

    providerSummary = {
      id: Number(provRow.id),
      businessName: provRow.business_name || userRow?.profile?.fullName || userRow?.userName || 'Service Provider',
      verificationStatus: provRow.verification_status || 'underReview',
      isVerified: Boolean(provRow.is_verified),
      isOnline: provRow.is_online !== false,
      rating: Number(provRow.rating || 0),
      completedJobsCount: Number(provRow.completed_jobs_count || 0),
      pendingRequestsCount: Number(settledValue(pendingReqRes, 0)),
      activeJobsCount: Number(settledValue(activeJobsRes, 0)),
      listingsCount: Number(settledValue(listingsRes, 0)),
    };
  }

  return {
    isAuthenticated: true,
    userId: Number(userId),
    fullName: userRow?.profile?.fullName || userRow?.userName || 'Resident',
    userName: userRow?.userName || '',
    avatarUrl: userRow?.profile?.avatarUrl || null,
    locationName: userRow?.profile?.locationName || null,
    primaryRole,
    isBusinessOwner: primaryRole === 'business',
    isServiceProvider: primaryRole === 'provider',
    isSocietyAdmin: primaryRole === 'society_admin',
    isGlobalAdmin,
    businessSummary: primaryRole === 'business' ? businessSummary : null,
    providerSummary: primaryRole === 'provider' ? providerSummary : null,
  };
};

const loadActivitySummary = async (userId, scope = 'resident') => {
  if (!userId) {
    return {
      unreadNotifications: 0,
      activeBookingsCount: 0,
      activeBookings: [],
      activeOrdersCount: 0,
      activeOrders: [],
      upcomingRsvpsCount: 0,
    };
  }

  const [unreadRes, activeBookingsCountRes, activeBookingsRes, activeOrdersCountRes, activeOrdersRes, rsvpCountRes] =
    await Promise.allSettled([
      getUnreadCount(userId, { scope }),
      ServiceBooking.count({
        where: {
          user_id: userId,
          is_deleted: false,
          status: { [Op.in]: ACTIVE_BOOKING_STATUSES },
        },
      }),
      ServiceBooking.findAll({
        where: {
          user_id: userId,
          is_deleted: false,
          status: { [Op.in]: ACTIVE_BOOKING_STATUSES },
        },
        include: [
          { model: ServiceListing, as: 'listing', attributes: ['id', 'title'], required: false },
          { model: ServiceProviderProfile, as: 'provider', attributes: ['id', 'business_name'], required: false },
        ],
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        limit: 3,
      }),
      BusinessOrder.count({
        where: {
          customer_user_id: userId,
          is_deleted: false,
          status: { [Op.in]: ACTIVE_ORDER_STATUSES },
        },
      }),
      BusinessOrder.findAll({
        where: {
          customer_user_id: userId,
          is_deleted: false,
          status: { [Op.in]: ACTIVE_ORDER_STATUSES },
        },
        include: [
          { model: BusinessProfile, as: 'business', attributes: ['id', 'businessName', 'logo_url'], required: false },
        ],
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        limit: 3,
      }),
      EventParticipant.count({
        where: {
          user_id: userId,
          status: { [Op.in]: ['going', 'interested'] },
          is_deleted: false,
          is_active: true,
        },
      }),
    ]);

  const activeBookings = settledValue(activeBookingsRes, []).map((b) => ({
    id: Number(b.id),
    bookingReference: b.booking_reference || `BK-${b.id}`,
    title: b.listing?.title || 'Home Service',
    providerName: b.provider?.business_name || 'Verified Professional',
    status: b.status || 'pending',
    scheduledAt: b.scheduled_at || null,
    timeSlot: b.time_slot || null,
    amount: b.amount != null ? Number(b.amount) : null,
  }));

  const activeOrders = settledValue(activeOrdersRes, []).map((o) => ({
    id: Number(o.id),
    orderNumber: o.order_number || `ORD-${o.id}`,
    businessId: Number(o.business_id),
    businessName: o.business?.businessName || 'Local Store',
    businessLogo: o.business?.logo_url || null,
    status: o.status || 'new',
    deliveryType: o.delivery_type || 'home_delivery',
    totalAmount: o.total_amount != null ? Number(o.total_amount) : 0,
  }));

  return {
    unreadNotifications: Number(settledValue(unreadRes, 0)),
    activeBookingsCount: Number(settledValue(activeBookingsCountRes, activeBookings.length)),
    activeBookings,
    activeOrdersCount: Number(settledValue(activeOrdersCountRes, activeOrders.length)),
    activeOrders,
    upcomingRsvpsCount: Number(settledValue(rsvpCountRes, 0)),
  };
};

const loadPromoBanners = async (nearbyShops = []) => {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);

  const [adBannersRes, shopOffersRes] = await Promise.allSettled([
    AdBanner.findAll({
      where: {
        is_deleted: false,
        status: 'active',
        start_date: { [Op.lte]: now },
        end_date: { [Op.gte]: now },
      },
      order: [['id', 'DESC']],
      limit: 5,
    }),
    BusinessOffer.findAll({
      where: {
        is_deleted: false,
        is_active: true,
        ...(nearbyShops.length > 0
          ? { business_id: { [Op.in]: nearbyShops.map((s) => Number(s.id)).filter(Boolean) } }
          : {}),
        [Op.and]: [
          { [Op.or]: [{ valid_from: null }, { valid_from: { [Op.lte]: todayStr } }] },
          { [Op.or]: [{ valid_to: null }, { valid_to: { [Op.gte]: todayStr } }] },
        ],
      },
      include: [
        {
          model: BusinessProfile,
          as: 'business',
          attributes: ['id', 'businessName', 'logo_url', 'is_verified', 'is_active'],
          where: { is_deleted: false, is_active: true, is_verified: true },
          required: true,
        },
      ],
      order: [['priority', 'DESC'], ['id', 'DESC']],
      limit: 5,
    }),
  ]);

  const adBanners = settledValue(adBannersRes, []).map((b) => ({
    id: Number(b.id),
    source: 'ad_banner',
    title: b.title,
    subtitle: 'Featured on SmartGali',
    imageUrl: b.image_url,
    redirectUrl: b.redirect_url || null,
    promoCode: null,
    badge: 'Featured',
    businessId: null,
  }));

  const offerBanners = settledValue(shopOffersRes, []).map((o) => {
    const discPct = o.discount_percent != null ? `${Number(o.discount_percent).toFixed(0)}% OFF` : (o.discount || 'Special Offer');
    return {
      id: Number(o.id),
      source: 'business_offer',
      title: o.title,
      subtitle: `${o.business?.businessName || 'Local Store'} • ${discPct}`,
      imageUrl: o.image || o.business?.logo_url || null,
      redirectUrl: null,
      promoCode: o.promo_code || null,
      badge: o.banner_badge || discPct,
      businessId: Number(o.business_id),
    };
  });

  return [...adBanners, ...offerBanners];
};

const loadSocietySection = async (userId) => {
  const [mySocRes, totalSocietiesRes] = await Promise.allSettled([
    userId ? profileService.getMySociety(userId) : Promise.resolve(null),
    SocietyProfile.count({ where: { is_deleted: false, is_active: true } }),
  ]);

  const society = settledValue(mySocRes, null);
  const totalSocieties = Number(settledValue(totalSocietiesRes, 0));

  if (!society || !society.id) {
    return {
      isMember: false,
      society: null,
      latestAnnouncements: [],
      openComplaintsCount: 0,
      totalSocietiesCount: totalSocieties,
    };
  }

  const societyRole = String(society.membership?.role || 'member').toLowerCase();
  const isAdminOrCommittee = societyRole === 'admin' || societyRole === 'committee';

  const [annRes, compRes] = await Promise.allSettled([
    societyAnnouncementService.getAllAnnouncements(society.id, { limit: 3, page: 1 }),
    isAdminOrCommittee
      ? societyComplaintService.getComplaintSummary(society.id)
      : SocietyComplaint.count({
          where: {
            society_id: society.id,
            user_id: userId,
            is_deleted: false,
            status: { [Op.notIn]: ['resolved', 'closed'] },
          },
        }),
  ]);

  const announcementsPayload = settledValue(annRes, { data: [], total: 0 });
  const latestAnnouncements = (announcementsPayload.data || []).slice(0, 3).map((a) => ({
    id: Number(a.id),
    title: a.title,
    summary: a.summary || a.message || '',
    category: a.category || 'general',
    priority: a.priority || 'medium',
    isPinned: Boolean(a.is_pinned),
    publishedAt: a.published_at || a.created_at || null,
  }));

  const compVal = settledValue(compRes, 0);
  const openComplaintsCount =
    typeof compVal === 'number'
      ? compVal
      : Number(compVal?.open || 0) + Number(compVal?.assigned || 0) + Number(compVal?.in_progress || 0);

  return {
    isMember: true,
    society,
    latestAnnouncements,
    announcementsCount: Number(announcementsPayload.total || latestAnnouncements.length),
    openComplaintsCount,
    totalSocietiesCount: totalSocieties,
  };
};

export const getSuperHomeOverview = async ({ user = null, query = {} } = {}) => {
  const userId = user?.id || user?.userId || null;
  const locQuery = extractLocationQuery(query);

  const normalizedHomeRole = normalizeRole(user?.userRole);
  const unreadScope =
    normalizedHomeRole === 'society_admin'
      ? 'society_admin'
      : (normalizedHomeRole === 'admin' || normalizedHomeRole === 'super_admin'
          ? 'admin'
          : 'resident');

  const [
    userContextRes,
    activityRes,
    serviceCatsRes,
    serviceListingsRes,
    bizCatsRes,
    nearbyBizRes,
    nearbyProdRes,
    societySectionRes,
    eventsRes,
    communitiesRes,
    feedRes,
  ] = await Promise.allSettled([
    loadUserContext(userId, user),
    loadActivitySummary(userId, unreadScope),
    serviceCategoryService.getAllCategories(),
    serviceListingService.getAllListings({ ...locQuery, page: 1, limit: 8 }),
    businessCategoryService.getAllCategories(),
    businessProfileService.getNearbyBusinesses({
      ...locQuery,
      limit: 8,
      page: 1,
      _viewerUserId: userId,
    }),
    businessProductService.getPublicProductsNearby({
      ...locQuery,
      limit: 10,
      page: 1,
      sort: 'discount',
      _viewerUserId: userId,
    }),
    loadSocietySection(userId),
    locQuery.lat != null && locQuery.lng != null
      ? eventService.getNearbyEvents({
          lat: locQuery.lat,
          lng: locQuery.lng,
          radiusKm: locQuery.radius_km || 50,
          limit: 6,
          user,
          upcomingOnly: true,
        })
      : eventService.getUpcomingEvents({ limit: 6, user, upcomingOnly: true }),
    communityService.getAllCommunities({
      limit: 6,
      page: 1,
      viewerUserId: userId,
      onlyDiscoverable: true,
    }),
    userId ? getHomeFeed(userId, { limit: 3 }) : Promise.resolve({ timeline: [], posts: [] }),
  ]);

  const userContext = settledValue(userContextRes, {
    isAuthenticated: Boolean(userId),
    userId,
    primaryRole: normalizeRole(user?.userRole),
  });
  const activity = settledValue(activityRes, {
    unreadNotifications: 0,
    activeBookingsCount: 0,
    activeBookings: [],
    activeOrdersCount: 0,
    activeOrders: [],
    upcomingRsvpsCount: 0,
  });

  const serviceCategories = settledValue(serviceCatsRes, []);
  const serviceListingsPayload = settledValue(serviceListingsRes, { rows: [], total: 0 });
  const featuredServices = (serviceListingsPayload.rows || []).map(toPublicServiceListing);

  const businessCategories = settledValue(bizCatsRes, []);
  const nearbyShopsPayload = settledValue(nearbyBizRes, { items: [], businesses: [], total: 0 });
  const nearbyShops = nearbyShopsPayload.items || nearbyShopsPayload.businesses || [];

  const nearbyProductsPayload = settledValue(nearbyProdRes, { items: [], products: [], total: 0 });
  const featuredProducts = nearbyProductsPayload.items || nearbyProductsPayload.products || [];

  const societySection = settledValue(societySectionRes, {
    isMember: false,
    society: null,
    latestAnnouncements: [],
    openComplaintsCount: 0,
    totalSocietiesCount: 0,
  });

  let eventsPayload = settledValue(eventsRes, { events: [], total: 0 });
  if ((!eventsPayload.events || eventsPayload.events.length === 0) && locQuery.lat != null) {
    // Fallback to upcoming platform/community events if geo events radius had none
    const fallbackEvents = await eventService
      .getUpcomingEvents({ limit: 6, user, upcomingOnly: true })
      .catch(() => ({ events: [], total: 0 }));
    eventsPayload = fallbackEvents;
  }

  const communitiesPayload = settledValue(communitiesRes, { communities: [], total: 0 });
  const feedPayload = settledValue(feedRes, { timeline: [], posts: [] });
  let recentFeed = (feedPayload.timeline || feedPayload.posts || []).slice(0, 3);
  if (recentFeed.length === 0) {
    recentFeed = await loadPublicFeedFallback(locQuery, 3).catch(() => []);
  }
  const promoBanners = await loadPromoBanners(nearbyShops).catch(() => []);

  return {
    generated_at: new Date().toISOString(),
    location_context: nearbyShopsPayload.location_context || locQuery,
    user_context: userContext,
    activity,
    promo_banners: promoBanners,
    services_section: {
      categories: serviceCategories,
      featured_listings: featuredServices,
      total_nearby: Number(serviceListingsPayload.total || featuredServices.length),
    },
    businesses_section: {
      categories: businessCategories,
      nearby_shops: nearbyShops,
      featured_products: featuredProducts,
      total_shops: Number(nearbyShopsPayload.total || nearbyShops.length),
      total_products: Number(nearbyProductsPayload.total || featuredProducts.length),
    },
    society_section: societySection,
    community_section: {
      upcoming_events: eventsPayload.events || [],
      communities: communitiesPayload.communities || [],
      total_communities: Number(communitiesPayload.total || (communitiesPayload.communities || []).length),
      recent_feed: recentFeed,
    },
    module_stats: {
      servicesCount: Number(serviceListingsPayload.total || featuredServices.length),
      serviceCategoriesCount: serviceCategories.length,
      shopsCount: Number(nearbyShopsPayload.total || nearbyShops.length),
      productsCount: Number(nearbyProductsPayload.total || featuredProducts.length),
      eventsCount: Number(eventsPayload.total ?? (eventsPayload.events || []).length),
      communitiesCount: Number(communitiesPayload.total || (communitiesPayload.communities || []).length),
      activeBookingsCount: Number(activity.activeBookingsCount || 0),
      activeOrdersCount: Number(activity.activeOrdersCount || 0),
      unreadNotifications: Number(activity.unreadNotifications || 0),
    },
  };
};

export const searchSuperHome = async ({ user = null, query = {} } = {}) => {
  const userId = user?.id || user?.userId || null;
  const searchTerm = (query.q ?? query.search ?? '').toString().trim();
  const locQuery = extractLocationQuery(query);

  if (!searchTerm) {
    return {
      query: '',
      services: [],
      shops: [],
      products: [],
      events: [],
      communities: [],
    };
  }

  const [servicesRes, shopsRes, productsRes, eventsRes, communitiesRes] = await Promise.allSettled([
    serviceListingService.getAllListings({ ...locQuery, search: searchTerm, page: 1, limit: 8 }),
    businessProfileService.getNearbyBusinesses({
      ...locQuery,
      search: searchTerm,
      limit: 8,
      page: 1,
      _viewerUserId: userId,
    }),
    businessProductService.getPublicProductsNearby({
      ...locQuery,
      search: searchTerm,
      limit: 10,
      page: 1,
      _viewerUserId: userId,
    }),
    eventService.getUpcomingEvents({ search: searchTerm, limit: 6, user }),
    communityService.getAllCommunities({ search: searchTerm, limit: 6, page: 1 }),
  ]);

  const servicesPayload = settledValue(servicesRes, { rows: [] });
  const shopsPayload = settledValue(shopsRes, { items: [], businesses: [] });
  const productsPayload = settledValue(productsRes, { items: [], products: [] });
  const eventsPayload = settledValue(eventsRes, { events: [] });
  const communitiesPayload = settledValue(communitiesRes, { communities: [] });

  return {
    query: searchTerm,
    services: (servicesPayload.rows || []).map(toPublicServiceListing),
    shops: shopsPayload.items || shopsPayload.businesses || [],
    products: productsPayload.items || productsPayload.products || [],
    events: eventsPayload.events || [],
    communities: communitiesPayload.communities || [],
  };
};
