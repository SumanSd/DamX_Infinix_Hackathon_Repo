import mongoose from 'mongoose';
import { Inventory, Reservation } from '../models/index.js';

export const todayKey = (date = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
export const supportsTransactions = () => mongoose.connection.client?.topology?.description?.type !== 'Single';

export function canteenIsOpen(submittedAt, now = new Date()) {
  if (!submittedAt || todayKey(submittedAt) !== todayKey(now)) return false;
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  return hm >= '07:00';
}

export async function releaseReservation(reservationId, status = 'expired') {
  if (!supportsTransactions()) {
    const reservation = await Reservation.findOneAndUpdate(
      { _id: reservationId, status: 'active', ...(status === 'expired' ? { expiresAt: { $lte: new Date() } } : {}) },
      { $set: { status } }, { returnDocument: 'after' }
    );
    if (!reservation) return;
    for (const item of reservation.items) {
      await Inventory.updateOne({ _id: item.inventoryId, reservedQuantity: { $gte: item.quantity } }, { $inc: { availableQuantity: item.quantity, reservedQuantity: -item.quantity } });
    }
    return;
  }
  const session = await Reservation.startSession();
  try {
    await session.withTransaction(async () => {
      const reservation = await Reservation.findOneAndUpdate(
        { _id: reservationId, status: 'active', ...(status === 'expired' ? { expiresAt: { $lte: new Date() } } : {}) },
        { $set: { status } }, { returnDocument: 'after', session }
      );
      if (!reservation) return;
      for (const item of reservation.items) {
        await Inventory.updateOne({ _id: item.inventoryId }, { $inc: { availableQuantity: item.quantity, reservedQuantity: -item.quantity } }, { session });
      }
    });
  } finally { await session.endSession(); }
}

export async function expireReservations(io) {
  const expired = await Reservation.find({ status: 'active', expiresAt: { $lte: new Date() } }).select('_id');
  for (const item of expired) {
    await releaseReservation(item._id, 'expired');
    io.to('students').emit('inventory:updated');
    io.to('admins').emit('inventory:updated');
  }
}
