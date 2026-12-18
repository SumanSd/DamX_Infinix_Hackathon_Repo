import { Router } from 'express';
import mongoose from 'mongoose';
import { CanteenSession, Complaint, Inventory, MenuItem, Order, Reservation } from '../models/index.js';
import { requireAuth } from '../middleware/auth.js';
import { canteenIsOpen, todayKey, releaseReservation, supportsTransactions } from '../services/inventory.js';
import { randomInt } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { createCollectionOtpFields, studentOrderResponse } from '../services/orderOtp.js';

const router = Router();
router.use(requireAuth('student'));

async function reserveOnStandalone(studentId, quantities, fulfillmentType) {
  const ids = [...quantities.keys()];
  const products = await MenuItem.find({ _id: { $in: ids }, isActive: true });
  if (products.length !== ids.length) throw Object.assign(new Error('One or more cart items are no longer available.'), { status: 409 });
  const date = todayKey();
  const canteens = [...new Set(products.map(product => product.canteenType))];
  const [openings, inventory] = await Promise.all([
    CanteenSession.find({ date, canteenType: { $in: canteens } }),
    Inventory.find({ menuItemId: { $in: ids }, date })
  ]);
  const openByCanteen = new Map(openings.map(row => [row.canteenType, canteenIsOpen(row.stockSubmittedAt)]));
  const inventoryByItem = new Map(inventory.map(row => [String(row.menuItemId), row]));
  const reserved = [];
  const snapshots = [];
  let totalAmount = 0;
  try {
    for (const product of products) {
      const quantity = quantities.get(String(product._id));
      if (!openByCanteen.get(product.canteenType)) throw Object.assign(new Error('A canteen in your cart is not open yet.'), { status: 409 });
      const stock = inventoryByItem.get(String(product._id));
      if (!stock) throw Object.assign(new Error(`${product.name} has no stock available today.`), { status: 409 });
      const result = await Inventory.updateOne({ _id: stock._id, availableQuantity: { $gte: quantity } }, { $inc: { availableQuantity: -quantity, reservedQuantity: quantity } });
      if (result.modifiedCount !== 1) throw Object.assign(new Error(`Not enough ${product.name} in stock. Please update your cart.`), { status: 409 });
      reserved.push({ inventoryId: stock._id, quantity });
      snapshots.push({ menuItemId: product._id, inventoryId: stock._id, name: product.name, canteenType: product.canteenType, category: product.category, quantity, unitPrice: product.price });
      totalAmount += quantity * product.price;
    }
    return await Reservation.create({ studentId, items: snapshots, totalAmount, fulfillmentType, expiresAt: new Date(Date.now() + 120000), status: 'active' });
  } catch (error) {
    for (const row of reserved) await Inventory.updateOne({ _id: row.inventoryId, reservedQuantity: { $gte: row.quantity } }, { $inc: { availableQuantity: row.quantity, reservedQuantity: -row.quantity } });
    throw error;
  }
}

router.get('/menu', async (_req, res) => {
  const date = todayKey();
  const [items, inventories, sessions] = await Promise.all([
    MenuItem.find({ isActive: true }).sort({ canteenType: 1, category: 1, name: 1 }).lean(),
    Inventory.find({ date }).lean(), CanteenSession.find({ date }).lean()
  ]);
  const stock = new Map(inventories.map(x => [String(x.menuItemId), x]));
  const opening = new Map(sessions.map(x => [x.canteenType, canteenIsOpen(x.stockSubmittedAt)]));
  res.json({ menu: items.map(item => { const inv = stock.get(String(item._id)); const isOpen = Boolean(opening.get(item.canteenType)); return { id: item._id, name: item.name, canteenType: item.canteenType, category: item.category, price: item.price, image: item.image, availableQuantity: isOpen ? (inv?.availableQuantity || 0) : 0, isOpen }; }), canteens: { food: Boolean(opening.get('food')), snacks: Boolean(opening.get('snacks')) } });
});

router.post('/reservations', async (req, res) => {
  const lines = req.body.items;
  const fulfillmentType = req.body.fulfillmentType;
  if (!Array.isArray(lines) || !lines.length || !['takeaway', 'dine-in'].includes(fulfillmentType)) return res.status(400).json({ message: 'Add items to your cart and choose takeaway or dine-in.' });
  const quantities = new Map();
  for (const line of lines) { const amount = Math.floor(Number(line.quantity)); if (!line.itemId || amount < 1 || amount > 20) return res.status(400).json({ message: 'Cart quantity must be between 1 and 20.' }); quantities.set(String(line.itemId), (quantities.get(String(line.itemId)) || 0) + amount); }
  if ([...quantities.values()].some(amount => amount > 20)) return res.status(400).json({ message: 'Maximum 20 of an item per order.' });
  if (!supportsTransactions()) {
    let localReservation;
    try { localReservation = await reserveOnStandalone(req.user.id, quantities, fulfillmentType); }
    catch (error) { return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not reserve your items locally.' }); }
    req.app.get('io').to('students').emit('inventory:updated'); req.app.get('io').to('admins').emit('inventory:updated');
    return res.status(201).json({ reservation: { id: localReservation._id, totalAmount: localReservation.totalAmount, fulfillmentType: localReservation.fulfillmentType, expiresAt: localReservation.expiresAt, items: localReservation.items } });
  }
  const session = await Reservation.startSession();
  let reservation;
  try {
    await session.withTransaction(async () => {
      const ids = [...quantities.keys()];
      const products = await MenuItem.find({ _id: { $in: ids }, isActive: true }).session(session);
      if (products.length !== ids.length) throw Object.assign(new Error('One or more cart items are no longer available.'), { status: 409 });
      const date = todayKey();
      const canteens = [...new Set(products.map(p => p.canteenType))];
      const openings = await CanteenSession.find({ date, canteenType: { $in: canteens } }).session(session);
      const openByCanteen = new Map(openings.map(x => [x.canteenType, canteenIsOpen(x.stockSubmittedAt)]));
      const invRows = await Inventory.find({ menuItemId: { $in: ids }, date }).session(session);
      const invByItem = new Map(invRows.map(x => [String(x.menuItemId), x]));
      const snapshots = [];
      let totalAmount = 0;
      for (const product of products) {
        const qty = quantities.get(String(product._id));
        if (!openByCanteen.get(product.canteenType)) throw Object.assign(new Error('A canteen in your cart is not open yet.'), { status: 409 });
        const inv = invByItem.get(String(product._id));
        if (!inv) throw Object.assign(new Error(`${product.name} has no stock available today.`), { status: 409 });
        const reserved = await Inventory.updateOne({ _id: inv._id, availableQuantity: { $gte: qty } }, { $inc: { availableQuantity: -qty, reservedQuantity: qty } }, { session });
        if (reserved.modifiedCount !== 1) throw Object.assign(new Error(`Not enough ${product.name} in stock. Please update your cart.`), { status: 409 });
        snapshots.push({ menuItemId: product._id, inventoryId: inv._id, name: product.name, canteenType: product.canteenType, category: product.category, quantity: qty, unitPrice: product.price });
        totalAmount += qty * product.price;
      }
      [reservation] = await Reservation.create([{ studentId: req.user.id, items: snapshots, totalAmount, fulfillmentType, expiresAt: new Date(Date.now() + 120000), status: 'active' }], { session });
    });
  } catch (error) { return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not reserve your items. MongoDB transactions require a replica set; use MongoDB Atlas or a local replica set.' }); }
  finally { await session.endSession(); }
  req.app.get('io').to('students').emit('inventory:updated'); req.app.get('io').to('admins').emit('inventory:updated');
  res.status(201).json({ reservation: { id: reservation._id, totalAmount: reservation.totalAmount, fulfillmentType: reservation.fulfillmentType, expiresAt: reservation.expiresAt, items: reservation.items } });
});

router.delete('/reservations/:id', async (req, res) => {
  await releaseReservation(req.params.id, 'cancelled');
  req.app.get('io').to('students').emit('inventory:updated'); req.app.get('io').to('admins').emit('inventory:updated');
  res.json({ ok: true });
});

router.patch('/reservations/:id/fulfillment', async (req, res) => {
  if (!['takeaway', 'dine-in'].includes(req.body.fulfillmentType)) return res.status(400).json({ message: 'Choose takeaway or dine-in.' });
  const reservation = await Reservation.findOneAndUpdate({ _id: req.params.id, studentId: req.user.id, status: 'active', expiresAt: { $gt: new Date() } }, { $set: { fulfillmentType: req.body.fulfillmentType } }, { returnDocument: 'after' });
  if (!reservation) return res.status(409).json({ message: 'This reservation expired. Please start checkout again.' });
  res.json({ ok: true });
});

router.post('/reservations/:id/confirm', async (req, res) => {
  const paymentMethod = req.body.paymentMethod === 'CASH_ON_PICKUP' ? 'CASH_ON_PICKUP' : 'ONLINE';
  if (!supportsTransactions()) {
    const alreadyConfirmed = await Reservation.findOne({ _id: req.params.id, studentId: req.user.id, status: 'confirmed' });
    if (alreadyConfirmed) return res.json({ orders: (await Order.find({ reservationId: alreadyConfirmed._id }).select('+collectionOtpEncrypted').sort({ canteenType: 1 })).map(studentOrderResponse) });
    const reservation = await Reservation.findOneAndUpdate({ _id: req.params.id, studentId: req.user.id, status: 'active', expiresAt: { $gt: new Date() } }, { $set: { status: 'confirming', paymentMethod } }, { returnDocument: 'after' });
    if (!reservation) return res.status(409).json({ message: 'This reservation has expired or was already completed. Please start checkout again.' });
    const moved = [];
    try {
      const activeCount = await Order.countDocuments({ canteenType: { $in: [...new Set(reservation.items.map(item => item.canteenType))] }, status: { $in: ['placed', 'packing'] } });
      if (activeCount >= Math.max(1, Number(process.env.MAX_ACTIVE_ORDERS || 50))) throw Object.assign(new Error('The kitchen queue is at capacity. Please try again shortly.'), { status: 409 });
      const grouped = new Map();
      for (const item of reservation.items) { const list = grouped.get(item.canteenType) || []; list.push(item); grouped.set(item.canteenType, list); }
      for (const item of reservation.items) {
        const result = await Inventory.updateOne({ _id: item.inventoryId, reservedQuantity: { $gte: item.quantity } }, { $inc: { reservedQuantity: -item.quantity, soldQuantity: item.quantity } });
        if (result.modifiedCount !== 1) throw new Error(`Could not consume reserved stock for ${item.name}.`);
        moved.push(item);
      }
      const orderDocs = [];
      const reservedOtpHashes = new Set();
      for (const [canteenType, items] of grouped) {
        const prefix = canteenType === 'food' ? 'F' : 'S';
        const otpFields = await createCollectionOtpFields(Order, reservedOtpHashes);
        orderDocs.push({ studentId: req.user.id, studentRegisterNumber: req.user.loginId, reservationId: reservation._id, token: `${prefix}-${randomInt(100000, 1000000)}`, canteenType, items: items.map(({ menuItemId, name, category, quantity, unitPrice }) => ({ menuItemId, name, category, quantity, unitPrice })), totalAmount: items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0), fulfillmentType: reservation.fulfillmentType, status: 'placed', paymentMethod: reservation.paymentMethod, paymentStatus: reservation.paymentMethod === 'CASH_ON_PICKUP' ? 'UNPAID' : 'PAID', collectionOtpEncrypted: otpFields.collectionOtpEncrypted, collectionOtpHash: otpFields.collectionOtpHash, otpFailedAttempts: 0, otpLockedUntil: null });
      }
      const orders = await Order.create(orderDocs);
      await Reservation.updateOne({ _id: reservation._id, status: 'confirming' }, { $set: { status: 'confirmed' } });
      const io = req.app.get('io');
      for (const order of orders) { io.to(`canteen:${order.canteenType}`).emit('orders:new', { orderId: order._id }); io.to(`student:${req.user.id}`).emit('orders:updated'); }
      io.to('admins').emit('orders:updated'); io.to('students').emit('inventory:updated'); io.to('admins').emit('inventory:updated');
      return res.status(201).json({ orders: orders.map(studentOrderResponse) });
    } catch (error) {
      await Order.deleteMany({ reservationId: reservation._id });
      for (const item of moved) await Inventory.updateOne({ _id: item.inventoryId, soldQuantity: { $gte: item.quantity } }, { $inc: { reservedQuantity: item.quantity, soldQuantity: -item.quantity } });
      await Reservation.updateOne({ _id: reservation._id, status: 'confirming' }, { $set: { status: 'active' } });
      if (reservation.expiresAt <= new Date()) await releaseReservation(reservation._id, 'expired');
      return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not confirm your order. The stock reservation was restored; please try again.' });
    }
  }
  const existing = await Reservation.findOne({ _id: req.params.id, studentId: req.user.id, status: 'confirmed' });
  if (existing) return res.json({ orders: (await Order.find({ reservationId: existing._id }).select('+collectionOtpEncrypted').sort({ canteenType: 1 })).map(studentOrderResponse) });
  const session = await Reservation.startSession();
  let orders = [];
  try {
    await session.withTransaction(async () => {
      const reservation = await Reservation.findOneAndUpdate({ _id: req.params.id, studentId: req.user.id, status: 'active', expiresAt: { $gt: new Date() } }, { $set: { status: 'confirmed', paymentMethod } }, { returnDocument: 'after', session });
      if (!reservation) throw Object.assign(new Error('This reservation has expired or was already completed. Please start checkout again.'), { status: 409 });
      const activeCount = await Order.countDocuments({ canteenType: { $in: [...new Set(reservation.items.map(item => item.canteenType))] }, status: { $in: ['placed', 'packing'] } }).session(session);
      if (activeCount >= Math.max(1, Number(process.env.MAX_ACTIVE_ORDERS || 50))) throw Object.assign(new Error('The kitchen queue is at capacity. Please try again shortly.'), { status: 409 });
      const grouped = new Map();
      for (const item of reservation.items) { const list = grouped.get(item.canteenType) || []; list.push(item); grouped.set(item.canteenType, list); }
      const reservedOtpHashes = new Set();
      for (const [canteenType, items] of grouped) {
        for (const item of items) await Inventory.updateOne({ _id: item.inventoryId, reservedQuantity: { $gte: item.quantity } }, { $inc: { reservedQuantity: -item.quantity, soldQuantity: item.quantity } }, { session });
        const prefix = canteenType === 'food' ? 'F' : 'S';
        const token = `${prefix}-${randomInt(100000, 1000000)}`;
        const totalAmount = items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
        const otpFields = await createCollectionOtpFields(Order, reservedOtpHashes);
        const [order] = await Order.create([{ studentId: req.user.id, studentRegisterNumber: req.user.loginId, reservationId: reservation._id, token, canteenType, items: items.map(({ menuItemId, name, category, quantity, unitPrice }) => ({ menuItemId, name, category, quantity, unitPrice })), totalAmount, fulfillmentType: reservation.fulfillmentType, status: 'placed', paymentMethod: reservation.paymentMethod, paymentStatus: reservation.paymentMethod === 'CASH_ON_PICKUP' ? 'UNPAID' : 'PAID', collectionOtpEncrypted: otpFields.collectionOtpEncrypted, collectionOtpHash: otpFields.collectionOtpHash, otpFailedAttempts: 0, otpLockedUntil: null }], { session });
        orders.push(order);
      }
    });
  } catch (error) { return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not confirm your order. Please try again.' }); }
  finally { await session.endSession(); }
  const io = req.app.get('io');
  for (const order of orders) { io.to(`canteen:${order.canteenType}`).emit('orders:new', { orderId: order._id }); io.to(`student:${req.user.id}`).emit('orders:updated'); }
  io.to('admins').emit('orders:updated'); io.to('students').emit('inventory:updated'); io.to('admins').emit('inventory:updated');
  res.status(201).json({ orders: orders.map(studentOrderResponse) });
});

router.delete('/orders/:id', async (req, res) => {
  const current = await Order.findOne({ _id: req.params.id, studentId: req.user.id, status: { $in: ['placed', 'packing'] } }).lean();
  if (!current) return res.status(409).json({ message: 'This order can no longer be cancelled.' });
  const paymentMethod = current.paymentMethod || (current.orderSource === 'OFFLINE' ? 'CASH_ON_PICKUP' : 'ONLINE');
  const paymentStatus = current.paymentStatus || 'PAID';
  const refundStatus = paymentMethod === 'ONLINE' && paymentStatus === 'PAID' ? 'PENDING_SIMULATED' : 'NOT_APPLICABLE';
  const order = await Order.findOneAndUpdate({ _id: req.params.id, studentId: req.user.id, status: current.status },
    { $set: { status: 'CANCELLED', cancelledAt: new Date(), refundStatus }, $unset: { collectionOtpEncrypted: 1, collectionOtpHash: 1, otpFailedAttempts: 1, otpLockedUntil: 1 } }, { returnDocument: 'before' });
  if (!order) return res.status(409).json({ message: 'This order can no longer be cancelled.' });
  let stockRestored = false;
  if (order.status === 'placed') {
    for (const item of order.items) {
      if (!item.menuItemId) continue;
      const updated = await Inventory.updateOne({ menuItemId: item.menuItemId, date: todayKey(), soldQuantity: { $gte: item.quantity } }, { $inc: { availableQuantity: item.quantity, soldQuantity: -item.quantity } });
      stockRestored ||= updated.modifiedCount === 1;
    }
  }
  const io = req.app.get('io');
  if (order.studentId) io.to(`student:${order.studentId}`).emit('orders:updated');
  io.to(`canteen:${order.canteenType}`).emit('orders:cancelled', { orderId: order._id, preparationStarted: order.status === 'packing' });
  io.to(`canteen:${order.canteenType}`).emit('orders:updated'); io.to('admins').emit('orders:updated');
  if (stockRestored) { io.to('students').emit('inventory:updated'); io.to('admins').emit('inventory:updated'); }
  res.json({ ok: true, orderId: order._id, refundStatus, stockRestored, preparationStarted: order.status === 'packing' });
});

router.get('/orders', async (req, res) => {
  const orders = await Order.find({ studentId: req.user.id }).select('+collectionOtpEncrypted').sort({ placedAt: -1 }).lean();
  const canteens = [...new Set(orders.filter(order => ['placed', 'packing'].includes(order.status)).map(order => order.canteenType))];
  const queue = await Order.find({ canteenType: { $in: canteens }, status: { $in: ['placed', 'packing'] } }).select('_id canteenType placedAt').sort({ placedAt: 1, _id: 1 }).lean();
  const queueMeta = new Map();
  for (const canteen of canteens) {
    const rows = queue.filter(order => order.canteenType === canteen);
    rows.forEach((order, index) => queueMeta.set(String(order._id), { queuePosition: index + 1, ordersAhead: index, estimatedWaitMinutes: (index + 1) * Math.max(1, Number(process.env.AVERAGE_PREPARATION_MINUTES || 3)), estimatedReadyAt: new Date(Date.now() + (index + 1) * Math.max(1, Number(process.env.AVERAGE_PREPARATION_MINUTES || 3)) * 60000) }));
  }
  res.json({ orders: orders.map(order => ({ ...studentOrderResponse(order), queueEstimate: queueMeta.get(String(order._id)) || (['ready_takeaway', 'ready_dining'].includes(order.status) ? { ready: true } : null) })) });
});

router.get('/complaints', async (req, res) => {
  const complaints = await Complaint.find({ studentId: req.user.id }).populate('orderId', 'status placedAt totalAmount canteenType').sort({ createdAt: -1 }).lean();
  res.json({ complaints });
});

router.post('/complaints', async (req, res) => {
  const { orderId, category, description } = req.body;
  const categories = ['Food quality','Incorrect order','Missing food item','Order delay','Payment or refund issue','Staff behaviour','Other'];
  if (!orderId || !categories.includes(category) || typeof description !== 'string' || description.trim().length < 5 || description.trim().length > 2000) return res.status(400).json({ message: 'Choose an order and category, then enter a description of 5–2000 characters.' });
  if (!mongoose.isValidObjectId(orderId)) return res.status(400).json({ message: 'Choose a valid order from your history.' });
  const order = await Order.findOne({ _id: orderId, studentId: req.user.id }).select('_id');
  if (!order) return res.status(404).json({ message: 'That order was not found in your account.' });
  const complaint = await Complaint.create({ complaintId: `CMP-${Date.now()}-${randomBytes(3).toString('hex').toUpperCase()}`, studentId: req.user.id, orderId: order._id, category, description: description.trim() });
  req.app.get('io').to('admins').emit('complaints:updated');
  res.status(201).json({ complaint, message: 'Your complaint was submitted.' });
});
export default router;
