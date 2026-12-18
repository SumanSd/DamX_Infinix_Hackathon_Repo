import bcrypt from 'bcryptjs';
import { CanteenSession, Complaint, Inventory, MenuItem, Order, Reservation, User } from '../models/index.js';
import { backfillActiveOrderOtps } from './orderOtp.js';

export async function initializeDatabase() {
  await Order.createCollection().catch(error => { if (error.code !== 48) throw error; });
  await User.updateMany({ role: 'staff', approvalStatus: { $exists: false } }, { $set: { approvalStatus: 'PENDING' } });

  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  const existingAdmin = await User.findOne({ role: 'admin' });
  if (!existingAdmin) {
    await User.create({ loginId: username, passwordHash: await bcrypt.hash(password, 10), role: 'admin' });
    console.log(`Created initial admin account: ${username}`);
  }

  const indexes = await Order.collection.indexes();
  const oldReservationIndex = indexes.find(index => index.key?.reservationId === 1 && index.key?.canteenType === 1 && !index.partialFilterExpression);
  if (oldReservationIndex) await Order.collection.dropIndex(oldReservationIndex.name);
  for (const model of [User, MenuItem, Inventory, CanteenSession, Reservation, Order, Complaint]) await model.createIndexes();
  await backfillActiveOrderOtps(Order);
}
