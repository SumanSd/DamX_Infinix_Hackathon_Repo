import mongoose from 'mongoose';
mongoose.set('autoIndex', false);

const userSchema = new mongoose.Schema({
  name: { type: String, default: '' },
  loginId: { type: String, required: true, unique: true, trim: true, uppercase: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['student', 'staff', 'admin'], required: true },
  canteenType: { type: String, enum: ['food', 'snacks', null], default: null },
  approvalStatus: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: undefined }
}, { timestamps: true });
userSchema.index({ role: 1 }, { unique: true, partialFilterExpression: { role: 'admin' } });

const menuItemSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  canteenType: { type: String, enum: ['food', 'snacks'], required: true },
  category: { type: String, required: true, trim: true },
  price: { type: Number, required: true, min: 0 },
  image: { type: String, default: '' },
  isActive: { type: Boolean, default: true }
}, { timestamps: true });
menuItemSchema.index({ canteenType: 1, name: 1 }, { unique: true });

const inventorySchema = new mongoose.Schema({
  menuItemId: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItem', required: true },
  date: { type: String, required: true },
  initialQuantity: { type: Number, default: 0, min: 0 },
  availableQuantity: { type: Number, default: 0, min: 0 },
  reservedQuantity: { type: Number, default: 0, min: 0 },
  soldQuantity: { type: Number, default: 0, min: 0 }
}, { timestamps: true });
inventorySchema.index({ menuItemId: 1, date: 1 }, { unique: true });

const sessionSchema = new mongoose.Schema({
  canteenType: { type: String, enum: ['food', 'snacks'], required: true },
  date: { type: String, required: true },
  stockSubmittedAt: { type: Date, default: null }
}, { timestamps: true });
sessionSchema.index({ canteenType: 1, date: 1 }, { unique: true });

const reservationSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  items: [{ menuItemId: mongoose.Schema.Types.ObjectId, inventoryId: mongoose.Schema.Types.ObjectId, name: String, canteenType: String, category: String, quantity: Number, unitPrice: Number }],
  totalAmount: { type: Number, required: true },
  fulfillmentType: { type: String, enum: ['takeaway', 'dine-in'], required: true },
  paymentMethod: { type: String, enum: ['ONLINE', 'CASH_ON_PICKUP'], default: 'ONLINE' },
  expiresAt: { type: Date, required: true },
  status: { type: String, enum: ['active', 'confirming', 'confirmed', 'cancelled', 'expired'], default: 'active' }
}, { timestamps: true });
reservationSchema.index({ status: 1, expiresAt: 1 });

const orderSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reservationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Reservation' },
  token: { type: String, required: true, unique: true },
  canteenType: { type: String, enum: ['food', 'snacks'], required: true },
  orderSource: { type: String, enum: ['ONLINE', 'OFFLINE'], default: 'ONLINE' },
  items: [{ menuItemId: mongoose.Schema.Types.ObjectId, name: String, category: String, quantity: Number, unitPrice: Number }],
  totalAmount: { type: Number, required: true },
  fulfillmentType: { type: String, enum: ['takeaway', 'dine-in'], required: true },
  status: { type: String, enum: ['placed', 'packing', 'ready_takeaway', 'ready_dining', 'dispatched', 'CANCELLED'], default: 'placed' },
  paymentMethod: { type: String, enum: ['ONLINE', 'CASH_ON_PICKUP'], default: 'ONLINE' },
  paymentStatus: { type: String, enum: ['UNPAID', 'PAID'], default: 'PAID' },
  refundStatus: { type: String, enum: ['NOT_APPLICABLE', 'PENDING_SIMULATED', 'REFUND_REQUESTED', 'REFUND_ACCEPTED', 'REFUNDED'], default: 'NOT_APPLICABLE' },
  cashCollectedAt: { type: Date, default: null },
  collectionOtpEncrypted: { type: String, default: undefined, select: false },
  collectionOtpHash: { type: String, default: undefined, select: false },
  otpFailedAttempts: { type: Number, default: 0, select: false },
  otpLockedUntil: { type: Date, default: null, select: false },
  customerName: { type: String, default: '' },
  cancelledAt: { type: Date, default: null },
  studentRegisterNumber: { type: String, default: '' },
  placedAt: { type: Date, default: Date.now },
  packingStartedAt: { type: Date, default: null },
  readyAt: { type: Date, default: null },
  dispatchedAt: { type: Date, default: null }
}, { timestamps: true });
orderSchema.index({ reservationId: 1, canteenType: 1 }, { unique: true, partialFilterExpression: { reservationId: { $exists: true } } });
orderSchema.index({ canteenType: 1, status: 1, placedAt: 1 });
orderSchema.index({ studentId: 1, placedAt: -1 });
orderSchema.index({ collectionOtpHash: 1 }, { unique: true, sparse: true });

export const User = mongoose.model('User', userSchema);
export const MenuItem = mongoose.model('MenuItem', menuItemSchema);
export const Inventory = mongoose.model('Inventory', inventorySchema);
export const CanteenSession = mongoose.model('CanteenSession', sessionSchema);
export const Reservation = mongoose.model('Reservation', reservationSchema);
export const Order = mongoose.model('Order', orderSchema);

const complaintSchema = new mongoose.Schema({
  complaintId: { type: String, required: true, unique: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
  category: { type: String, enum: ['Food quality','Incorrect order','Missing food item','Order delay','Payment or refund issue','Staff behaviour','Other'], required: true },
  description: { type: String, required: true, maxlength: 2000 },
  status: { type: String, enum: ['PENDING','IN_REVIEW','RESOLVED'], default: 'PENDING' },
  adminResponse: { type: String, default: '' }
}, { timestamps: true });
complaintSchema.index({ studentId: 1, createdAt: -1 });
export const Complaint = mongoose.model('Complaint', complaintSchema);
