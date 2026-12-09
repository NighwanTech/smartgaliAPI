import { DataTypes } from 'sequelize';
import sequelize from '../../config/db.js';

export const WEBSITE_LEAD_STATUSES = Object.freeze([
  'new',
  'contacted',
  'demo_scheduled',
  'qualified',
  'converted',
  'closed',
]);

const WebsiteLead = sequelize.define(
  'WebsiteLead',
  {
    id: {
      type: DataTypes.BIGINT.UNSIGNED,
      primaryKey: true,
      autoIncrement: true,
    },
    full_name: {
      type: DataTypes.STRING(150),
      allowNull: false,
    },
    phone: {
      type: DataTypes.STRING(30),
      allowNull: false,
    },
    email: {
      type: DataTypes.STRING(180),
      allowNull: false,
    },
    city: {
      type: DataTypes.STRING(120),
      allowNull: false,
    },
    organization: {
      type: DataTypes.STRING(180),
      allowNull: false,
      defaultValue: 'Individual',
    },
    role: {
      type: DataTypes.STRING(80),
      allowNull: false,
      defaultValue: 'RWA',
    },
    requirement: {
      type: DataTypes.STRING(255),
      allowNull: false,
    },
    message: {
      type: DataTypes.TEXT,
      allowNull: false,
    },
    status: {
      type: DataTypes.STRING(30),
      allowNull: false,
      defaultValue: 'new',
    },
    source: {
      type: DataTypes.STRING(50),
      allowNull: false,
      defaultValue: 'website_demo_form',
    },
    locale: {
      type: DataTypes.STRING(20),
      allowNull: false,
      defaultValue: 'en',
    },
    admin_notes: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    assigned_to: {
      type: DataTypes.STRING(120),
      allowNull: true,
    },
    is_deleted: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    created_by: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    updated_by: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    created_at: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
    updated_at: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
  },
  {
    tableName: 'website_leads',
    timestamps: false,
    indexes: [
      { name: 'idx_wl_status_deleted_created', fields: ['is_deleted', 'status', 'created_at'] },
      { name: 'idx_wl_email', fields: ['email'] },
      { name: 'idx_wl_phone', fields: ['phone'] },
    ],
  }
);

export default WebsiteLead;
