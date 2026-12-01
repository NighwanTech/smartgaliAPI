import { DataTypes } from 'sequelize';
import sequelize from '../../config/db.js';
import { commonFields } from '../../utils/commonFields.js';
import User from '../user/user.model.js';
import ServiceCategory from '../service_category/service_category.model.js';

const ServiceProviderProfile = sequelize.define('ServiceProviderProfile', {
  id: {
    type: DataTypes.BIGINT,
    primaryKey: true,
    autoIncrement: true,
  },
  user_id: {
    type: DataTypes.BIGINT,
    allowNull: true,
    references: {
      model: User,
      key: 'userId',
    }
  },
  service_category_id: {
    type: DataTypes.BIGINT,
    allowNull: true,
    references: {
      model: ServiceCategory,
      key: 'serviceCategoryId',
    }
  },
  business_name: {
    type: DataTypes.STRING(255),
    allowNull: true,
  },
  provider_type: {
    type: DataTypes.STRING(100),
    defaultValue: 'Independent Professional',
    allowNull: true,
  },
  description: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  experience: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  hourly_rate: {
    type: DataTypes.DECIMAL(10, 2),
    allowNull: true,
  },
  languages: {
    type: DataTypes.JSON,
    allowNull: true,
    defaultValue: [],
    get() {
      const raw = this.getDataValue('languages');
      if (!raw) return [];
      try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    },
    set(val) {
      if (Array.isArray(val)) {
        const unique = [...new Set(val.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))];
        this.setDataValue('languages', unique);
      } else if (typeof val === 'string') {
        try {
          const parsed = JSON.parse(val);
          if (Array.isArray(parsed)) {
            const unique = [...new Set(parsed.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))];
            this.setDataValue('languages', unique);
          } else {
            this.setDataValue('languages', val.trim() ? [val.trim()] : []);
          }
        } catch (_) {
          this.setDataValue('languages', val.trim() ? [val.trim()] : []);
        }
      } else {
        this.setDataValue('languages', []);
      }
    },
  },
  is_verified: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  verification_status: {
    type: DataTypes.STRING(50),
    defaultValue: 'notSubmitted',
  },
  rating: {
    type: DataTypes.DECIMAL(3, 2),
    defaultValue: 0.00,
  },
  review_count: {
    type: DataTypes.INTEGER,
    defaultValue: 0,
  },
  completed_jobs_count: {
    type: DataTypes.INTEGER,
    defaultValue: 0,
  },
  is_online: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  service_area: {
    type: DataTypes.TEXT,
    allowNull: true,
    get() {
      const raw = this.getDataValue('service_area');
      if (!raw) return null;
      try {
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (_) {
        return null;
      }
    },
    set(val) {
      this.setDataValue('service_area', val && typeof val === 'object' ? JSON.stringify(val) : val);
    }
  },
  availability: {
    type: DataTypes.TEXT,
    allowNull: true,
    get() {
      const raw = this.getDataValue('availability');
      if (!raw) return null;
      try {
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (_) {
        return null;
      }
    },
    set(val) {
      this.setDataValue('availability', val && typeof val === 'object' ? JSON.stringify(val) : val);
    }
  },
  auto_accept_bookings: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  priority_emergency_dispatch: {
    type: DataTypes.BOOLEAN,
    defaultValue: true,
  },
  vacation_mode: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
  pan_number: {
    type: DataTypes.STRING(20),
    allowNull: true,
  },
  gstin: {
    type: DataTypes.STRING(20),
    allowNull: true,
  },
  gst_exempt: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true,
  },
  legal_entity_type: {
    type: DataTypes.STRING(50),
    allowNull: false,
    defaultValue: 'individual',
  },
  gov_id_type: {
    type: DataTypes.STRING(50),
    allowNull: true,
  },
  gov_id_number: {
    type: DataTypes.STRING(100),
    allowNull: true,
  },
  bank_account_name: {
    type: DataTypes.STRING(150),
    allowNull: true,
  },
  bank_name: {
    type: DataTypes.STRING(150),
    allowNull: true,
  },
  bank_account_number: {
    type: DataTypes.STRING(40),
    allowNull: true,
  },
  bank_ifsc: {
    type: DataTypes.STRING(20),
    allowNull: true,
  },
  upi_id: {
    type: DataTypes.STRING(100),
    allowNull: true,
  },
  rejection_reason: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  submitted_at: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  reviewed_by: {
    type: DataTypes.BIGINT,
    allowNull: true,
  },
  reviewed_at: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  terms_accepted: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  terms_accepted_at: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  notification_preferences: {
    type: DataTypes.TEXT,
    allowNull: true,
    get() {
      const raw = this.getDataValue('notification_preferences');
      if (!raw) return { notifBookings: true, notifStatusReminders: true, notifReviews: true, notifPayouts: true };
      try {
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (_) {
        return { notifBookings: true, notifStatusReminders: true, notifReviews: true, notifPayouts: true };
      }
    },
    set(val) {
      this.setDataValue('notification_preferences', val && typeof val === 'object' ? JSON.stringify(val) : val);
    }
  },
  ...commonFields
}, {
  timestamps: false,
  tableName: 'service_provider_profiles',
});

// Setup relationships
ServiceProviderProfile.belongsTo(User, { foreignKey: 'user_id', as: 'user' });
ServiceProviderProfile.belongsTo(ServiceCategory, { foreignKey: 'service_category_id', as: 'category' });

export default ServiceProviderProfile;
