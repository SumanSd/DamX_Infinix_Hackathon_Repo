import { Router } from 'express';
import { CanteenSession, Inventory, MenuItem, Order } from '../models/index.js';
import { requireAuth } from '../middleware/auth.js';
import { todayKey } from '../services/inventory.js';
import { canteenIsOpen, supportsTransactions } from '../services/inventory.js';
import { randomInt } from 'node:crypto';
import { hashCollectionOtp } from '../services/orderOtp.js';

const router = Router();
router.use(requireAuth('staff'));

router.get('/dashboard', async (req, res) => {
  const date = todayKey();
  const [items, inventory, canteenSession, orders] = await Promise.all([
    MenuItem.find({ canteenType: req.user.canteenType }).sort({ category: 1, name: 1 }).lean(),
    Inventory.find({ date }).lean(),
    CanteenSession.findOne({ date, canteenType: req.user.canteenType }).lean(),
    Order.find({ canteenType: req.user.canteenType, status: { $nin: ['dispatched', 'CANCELLED'] } }).select('-collectionOtpEncrypted -collectionOtpHash -otpFailedAttempts -otpLockedUntil').sort({ placedAt: 1 }).lean()
  ]);
  const inv = new Map(inventory.map(x => [String(x.menuItemId), x]));
  res.json({ canteenType: req.user.canteenType, stockSubmittedAt: canteenSession?.stockSubmittedAt || null, items: items.map(x => ({ ...x, inventory: inv.get(String(x._id)) || null })), orders });
});

router.post('/offline-sales', async (req, res) => {
  if (!Array.isArray(req.body.items) || !req.body.items.length) return res.status(400).json({ message: 'Add at least one item to the sale.' });
  const quantities = new Map();
  for (const line of req.body.items) {
    const quantity = Math.floor(Number(line.quantity));
    if (!line.itemId || quantity < 1 || quantity > 100) return res.status(400).json({ message: 'Sale quantities must be between 1 and 100.' });
    quantities.set(String(line.itemId), (quantities.get(String(line.itemId)) || 0) + quantity);
  }
  if ([...quantities.values()].some(quantity => quantity > 100)) return res.status(400).json({ message: 'Maximum 100 of an item per sale.' });
  const date = todayKey();
  const changed = [];
  const createSale = async session => {
    const ids = [...quantities.keys()];
    const productQuery = MenuItem.find({ _id: { $in: ids }, canteenType: req.user.canteenType, isActive: true });
    const products = session ? await productQuery.session(session) : await productQuery;
    if (products.length !== ids.length) throw Object.assign(new Error('One or more selected items are not available in your canteen.'), { status: 409 });
    const openingQuery = CanteenSession.findOne({ date, canteenType: req.user.canteenType });
    const opening = session ? await openingQuery.session(session) : await openingQuery;
    if (!canteenIsOpen(opening?.stockSubmittedAt)) throw Object.assign(new Error('Your canteen is not open for sales yet.'), { status: 409 });
    const stockQuery = Inventory.find({ menuItemId: { $in: ids }, date });
    const stocks = session ? await stockQuery.session(session) : await stockQuery;
    const stockByItem = new Map(stocks.map(row => [String(row.menuItemId), row]));
    const snapshots = [];
    let totalAmount = 0;
    for (const product of products) {
      const quantity = quantities.get(String(product._id));
      const stock = stockByItem.get(String(product._id));
      if (!stock) throw Object.assign(new Error(`${product.name} has no stock available today.`), { status: 409 });
      const result = await Inventory.updateOne({ _id: stock._id, availableQuantity: { $gte: quantity } }, { $inc: { availableQuantity: -quantity, soldQuantity: quantity } }, session ? { session } : {});
      if (result.modifiedCount !== 1) throw Object.assign(new Error(`Not enough ${product.name} in stock.`), { status: 409 });
      changed.push({ inventoryId: stock._id, quantity });
      snapshots.push({ menuItemId: product._id, name: product.name, category: product.category, quantity, unitPrice: product.price });
      totalAmount += product.price * quantity;
    }
    const token = `${req.user.canteenType === 'food' ? 'F' : 'S'}-${randomInt(100000, 1000000)}`;
    const now = new Date();
    const [order] = await Order.create([{ canteenType: req.user.canteenType, orderSource: 'OFFLINE', items: snapshots, totalAmount, fulfillmentType: 'takeaway', status: 'dispatched', token, studentRegisterNumber: '', dispatchedAt: now }], session ? { session } : {});
    return order;
  };

  let order;
  if (supportsTransactions()) {
    const session = await Order.startSession();
    try { await session.withTransaction(async () => { order = await createSale(session); }); }
    catch (error) { return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not record the offline sale.' }); }
    finally { await session.endSession(); }
  } else {
    try { order = await createSale(null); }
    catch (error) {
      for (const row of changed) await Inventory.updateOne({ _id: row.inventoryId, soldQuantity: { $gte: row.quantity } }, { $inc: { availableQuantity: row.quantity, soldQuantity: -row.quantity } });
      return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not record the offline sale.' });
    }
  }
  const io = req.app.get('io');
  io.to('admins').emit('orders:updated'); io.to('admins').emit('inventory:updated');
  io.to('students').emit('inventory:updated'); io.to(`canteen:${req.user.canteenType}`).emit('orders:updated');
  res.status(201).json({ order });
});

router.post('/offline-orders', async (req, res) => {
  if (!Array.isArray(req.body.items) || !req.body.items.length) return res.status(400).json({ message: 'Add at least one item to the order.' });
  const quantities = new Map();
  for (const line of req.body.items) {
    const quantity = Math.floor(Number(line.quantity));
    if (!line.itemId || quantity < 1 || quantity > 100) return res.status(400).json({ message: 'Order quantities must be between 1 and 100.' });
    quantities.set(String(line.itemId), (quantities.get(String(line.itemId)) || 0) + quantity);
  }
  if ([...quantities.values()].some(quantity => quantity > 100)) return res.status(400).json({ message: 'Maximum 100 of an item per order.' });
  const date = todayKey(); const changed = [];
  const createOrder = async session => {
    const ids = [...quantities.keys()];
    let productsQuery = MenuItem.find({ _id: { $in: ids }, canteenType: req.user.canteenType, isActive: true });
    if (session) productsQuery = productsQuery.session(session);
    const products = await productsQuery;
    if (products.length !== ids.length) throw Object.assign(new Error('One or more selected items are unavailable.'), { status: 409 });
    let openingQuery = CanteenSession.findOne({ date, canteenType: req.user.canteenType }); if (session) openingQuery = openingQuery.session(session);
    const opening = await openingQuery;
    if (!canteenIsOpen(opening?.stockSubmittedAt)) throw Object.assign(new Error('Your canteen is not open for orders yet.'), { status: 409 });
    const activeCountQuery = Order.countDocuments({ canteenType: req.user.canteenType, status: { $in: ['placed', 'packing'] } });
    if (session) activeCountQuery.session(session);
    const activeCount = await activeCountQuery;
    const maxActive = Math.max(1, Number(process.env.MAX_ACTIVE_ORDERS || 50));
    if (activeCount >= maxActive) throw Object.assign(new Error('The kitchen queue is at capacity. Please try again shortly.'), { status: 409 });
    const stocksQuery = Inventory.find({ menuItemId: { $in: ids }, date }); if (session) stocksQuery.session(session);
    const stocks = await stocksQuery; const byItem = new Map(stocks.map(row => [String(row.menuItemId), row])); const snapshots = [];
    for (const product of products) {
      const quantity = quantities.get(String(product._id)); const stock = byItem.get(String(product._id));
      if (!stock) throw Object.assign(new Error(`${product.name} has no stock today.`), { status: 409 });
      const result = await Inventory.updateOne({ _id: stock._id, availableQuantity: { $gte: quantity } }, { $inc: { availableQuantity: -quantity, soldQuantity: quantity } }, session ? { session } : {});
      if (result.modifiedCount !== 1) throw Object.assign(new Error(`Not enough ${product.name} in stock.`), { status: 409 });
      changed.push({ inventoryId: stock._id, quantity });
      snapshots.push({ menuItemId: product._id, name: product.name, category: product.category, quantity, unitPrice: product.price });
    }
    const token = `${req.user.canteenType === 'food' ? 'F' : 'S'}-${randomInt(100000, 1000000)}`;
    const [order] = await Order.create([{ canteenType: req.user.canteenType, orderSource: 'OFFLINE', customerName: String(req.body.customerName || '').trim().slice(0, 100), items: snapshots,
      totalAmount: snapshots.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0), fulfillmentType: 'takeaway', status: 'placed', token,
      paymentMethod: 'CASH_ON_PICKUP', paymentStatus: 'UNPAID' }], session ? { session } : {});
    return order;
  };
  let order;
  if (supportsTransactions()) {
    const session = await Order.startSession();
    try { await session.withTransaction(async () => { order = await createOrder(session); }); }
    catch (error) { return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not create the offline order.' }); }
    finally { await session.endSession(); }
  } else {
    try { order = await createOrder(null); }
    catch (error) {
      for (const row of changed) await Inventory.updateOne({ _id: row.inventoryId, soldQuantity: { $gte: row.quantity } }, { $inc: { availableQuantity: row.quantity, soldQuantity: -row.quantity } });
      return res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not create the offline order.' });
    }
  }
  const io = req.app.get('io'); io.to(`canteen:${req.user.canteenType}`).emit('orders:new', { orderId: order._id }); io.to(`canteen:${req.user.canteenType}`).emit('orders:updated');
  io.to('admins').emit('orders:updated'); io.to('admins').emit('inventory:updated'); io.to('students').emit('inventory:updated');
  res.status(201).json({ order });
});

router.put('/stock', async (req, res) => {
  if (!Array.isArray(req.body.items)) return res.status(400).json({ message: 'Submit the stock quantities for your menu.' });
  const date = todayKey();
  const products = await MenuItem.find({ canteenType: req.user.canteenType });
  const submitted = new Map(req.body.items.map(x => [String(x.itemId), Math.max(0, Math.floor(Number(x.quantity) || 0))]));
  for (const product of products) {
    const requested = submitted.get(String(product._id)) ?? 0;
    const current = await Inventory.findOne({ menuItemId: product._id, date });
    if (current) {
      current.initialQuantity = Math.max(requested, current.reservedQuantity + current.soldQuantity);
      current.availableQuantity = Math.max(0, requested - current.reservedQuantity - current.soldQuantity);
      await current.save();
    } else await Inventory.create({ menuItemId: product._id, date, initialQuantity: requested, availableQuantity: requested, reservedQuantity: 0, soldQuantity: 0 });
  }
  await CanteenSession.findOneAndUpdate({ canteenType: req.user.canteenType, date }, { $set: { stockSubmittedAt: new Date() } }, { upsert: true, returnDocument: 'after' });
  const io = req.app.get('io'); io.to('students').emit('menu:updated'); io.to('admins').emit('menu:updated'); io.to('admins').emit('inventory:updated'); io.to(`canteen:${req.user.canteenType}`).emit('stock:updated');
  res.json({ ok: true, message: 'Today’s stock is live.' });
});

router.patch('/menu/:id', async (req, res) => {
  if (req.body.price !== undefined || req.body.name !== undefined || req.body.category !== undefined || req.body.canteenType !== undefined || req.body.image !== undefined) return res.status(403).json({ message: 'Only administrators can change menu details or prices.' });
  const changes = {};
  if (req.body.isActive !== undefined) changes.isActive = Boolean(req.body.isActive);
  const item = await MenuItem.findOneAndUpdate({ _id: req.params.id, canteenType: req.user.canteenType }, { $set: changes }, { returnDocument: 'after' });
  if (!item) return res.status(404).json({ message: 'Menu item not found.' });
  const io = req.app.get('io'); io.to('students').emit('menu:updated'); io.to('admins').emit('menu:updated'); io.to('admins').emit('inventory:updated'); res.json({ item });
});

router.post('/menu/:id/stock', async (req, res) => {
  const amount = Math.floor(Number(req.body.quantity) || 0);
  if (amount <= 0) return res.status(400).json({ message: 'Enter a quantity to add.' });
  const item = await MenuItem.findOne({ _id: req.params.id, canteenType: req.user.canteenType });
  if (!item) return res.status(404).json({ message: 'Menu item not found.' });
  const date = todayKey();
  const current = await Inventory.findOne({ menuItemId: item._id, date });
  if (current) { current.initialQuantity += amount; current.availableQuantity += amount; await current.save(); }
  else await Inventory.create({ menuItemId: item._id, date, initialQuantity: amount, availableQuantity: amount, reservedQuantity: 0, soldQuantity: 0 });
  const io = req.app.get('io'); io.to('students').emit('menu:updated'); io.to('admins').emit('inventory:updated'); res.json({ ok: true });
});

router.get('/orders', async (req, res) => {
  const orders = await Order.find({ canteenType: req.user.canteenType, status: { $in: ['dispatched', 'CANCELLED'] } }).select('-collectionOtpEncrypted -collectionOtpHash -otpFailedAttempts -otpLockedUntil').sort({ placedAt: -1 }).lean(); res.json({ orders });
});

router.patch('/orders/:id/payment', async (req, res) => {
  const order = await Order.findOneAndUpdate({ _id: req.params.id, canteenType: req.user.canteenType, paymentMethod: 'CASH_ON_PICKUP', paymentStatus: 'UNPAID', status: { $in: ['ready_takeaway', 'ready_dining'] } }, { $set: { paymentStatus: 'PAID', cashCollectedAt: new Date() } }, { returnDocument: 'after' });
  if (!order) return res.status(409).json({ message: 'Cash can only be recorded for an unpaid order that is ready for collection.' });
  const io = req.app.get('io'); if (order.studentId) io.to(`student:${order.studentId}`).emit('orders:updated'); io.to('admins').emit('orders:updated'); io.to(`canteen:${req.user.canteenType}`).emit('orders:updated');
  res.json({ order });
});

router.patch('/orders/:id/status', async (req, res) => {
  const transitions = { placed: ['packing'], packing: ['ready_takeaway', 'ready_dining'], ready_takeaway: ['dispatched'], ready_dining: ['dispatched'] };
  const order = await Order.findOne({ _id: req.params.id, canteenType: req.user.canteenType });
  if (!order) return res.status(404).json({ message: 'Order not found.' });
  if (!transitions[order.status]?.includes(req.body.status)) return res.status(400).json({ message: 'That status change is not allowed.' });
  if (req.body.status === 'dispatched' && order.orderSource !== 'OFFLINE') return res.status(409).json({ message: 'Verify the student collection OTP before dispatching this order.' });
  if (req.body.status === 'dispatched' && order.paymentStatus === 'UNPAID') return res.status(409).json({ message: 'Record cash payment before marking this order collected.' });
  const now = new Date();
  const currentStatus = order.status;
  const saved = await Order.findOneAndUpdate({ _id: order._id, canteenType: req.user.canteenType, status: currentStatus }, { $set: { status: req.body.status, ...(req.body.status === 'packing' && !order.packingStartedAt ? { packingStartedAt: now } : {}), ...(['ready_takeaway','ready_dining'].includes(req.body.status) && !order.readyAt ? { readyAt: now } : {}), ...(req.body.status === 'dispatched' ? { dispatchedAt: now } : {}) } }, { returnDocument: 'after' });
  if (!saved) return res.status(409).json({ message: 'This order changed just now. Refresh the queue.' });
  const io = req.app.get('io'); io.to(`student:${order.studentId}`).emit('orders:updated'); io.to(`canteen:${req.user.canteenType}`).emit('orders:updated'); io.to('admins').emit('orders:updated');
  res.json({ order: saved });
});

router.post('/orders/:id/verify-otp', async (req, res) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(400).json({ message: 'Choose a valid order.' });
  const otp = typeof req.body.otp === 'string' ? req.body.otp : '';
  if (!/^\d{6}$/.test(otp)) return res.status(400).json({ message: 'Enter the six-digit collection OTP.' });

  const readyStatuses = ['ready_takeaway', 'ready_dining'];
  const orderQuery = Order.findOne({ _id: req.params.id, canteenType: req.user.canteenType }).select('+collectionOtpHash +otpFailedAttempts +otpLockedUntil');
  const order = await orderQuery;
  if (!order) return res.status(404).json({ message: 'Order not found.' });
  if (order.orderSource === 'OFFLINE') return res.status(400).json({ message: 'Walk-in orders do not use a student collection OTP.' });
  if (!readyStatuses.includes(order.status)) return res.status(409).json({ message: 'This order is not ready for collection.' });
  if (order.paymentStatus === 'UNPAID') return res.status(409).json({ message: 'Record cash payment before dispatching this order.' });
  if (!order.collectionOtpHash) return res.status(409).json({ message: 'This order has no active collection OTP. Refresh the queue.' });

  const now = new Date();
  const maxAttempts = 5;
  const lockoutMs = 10 * 60 * 1000;
  if (order.otpLockedUntil && order.otpLockedUntil > now) return res.status(429).json({ message: 'Too many incorrect attempts. Try again in 10 minutes.' });
  if ((order.otpLockedUntil && order.otpLockedUntil <= now) || (order.otpFailedAttempts || 0) >= maxAttempts) {
    await Order.updateOne({ _id: order._id, canteenType: req.user.canteenType, otpLockedUntil: order.otpLockedUntil || null }, { $set: { otpFailedAttempts: 0, otpLockedUntil: null } });
  }

  const collectionOtpHash = hashCollectionOtp(otp);
  const dispatched = await Order.findOneAndUpdate({
    _id: order._id,
    canteenType: req.user.canteenType,
    orderSource: { $ne: 'OFFLINE' },
    status: { $in: readyStatuses },
    paymentStatus: { $ne: 'UNPAID' },
    collectionOtpHash,
    $or: [{ otpLockedUntil: { $exists: false } }, { otpLockedUntil: null }, { otpLockedUntil: { $lte: now } }]
  }, {
    $set: { status: 'dispatched', dispatchedAt: now },
    $unset: { collectionOtpEncrypted: 1, collectionOtpHash: 1, otpFailedAttempts: 1, otpLockedUntil: 1 }
  }, { returnDocument: 'after' });
  if (dispatched) {
    const io = req.app.get('io');
    if (dispatched.studentId) io.to(`student:${dispatched.studentId}`).emit('orders:updated');
    io.to(`canteen:${req.user.canteenType}`).emit('orders:updated');
    io.to('admins').emit('orders:updated');
    return res.json({ ok: true, order: dispatched });
  }

  const failed = await Order.findOneAndUpdate({
    _id: order._id,
    canteenType: req.user.canteenType,
    orderSource: { $ne: 'OFFLINE' },
    status: { $in: readyStatuses },
    collectionOtpHash: { $exists: true, $ne: collectionOtpHash },
    otpFailedAttempts: { $lt: maxAttempts },
    $or: [{ otpLockedUntil: { $exists: false } }, { otpLockedUntil: null }, { otpLockedUntil: { $lte: now } }]
  }, [{$set: {
    otpFailedAttempts: { $add: [{ $ifNull: ['$otpFailedAttempts', 0] }, 1] },
    otpLockedUntil: { $cond: [
      { $gte: [{ $add: [{ $ifNull: ['$otpFailedAttempts', 0] }, 1] }, maxAttempts] },
      new Date(now.getTime() + lockoutMs),
      '$otpLockedUntil'
    ] }
  }}], { returnDocument: 'after', updatePipeline: true }).select('+otpFailedAttempts +otpLockedUntil');
  if (failed?.otpLockedUntil && failed.otpLockedUntil > now) return res.status(400).json({ message: 'Incorrect OTP. Please try again.' });
  if (!failed) {
    const latest = await Order.findById(order._id).select('+otpLockedUntil +otpFailedAttempts').lean();
    if (latest?.otpLockedUntil && latest.otpLockedUntil > now) return res.status(429).json({ message: 'Too many incorrect attempts. Try again in 10 minutes.' });
    if (!latest || !readyStatuses.includes(latest.status)) return res.status(409).json({ message: 'This order is no longer ready for collection.' });
    return res.status(409).json({ message: 'This order changed just now. Refresh the queue.' });
  }
  return res.status(400).json({ message: 'Incorrect OTP. Please try again.' });
});
export default router;
