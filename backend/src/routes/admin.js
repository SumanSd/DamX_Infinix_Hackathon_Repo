import { Router } from 'express';
import { CanteenSession, Complaint, Inventory, MenuItem, Order, User } from '../models/index.js';
import { requireAuth } from '../middleware/auth.js';
import { canteenIsOpen, todayKey } from '../services/inventory.js';
import insightsRoutes from './adminInsights.js';

const router = Router();
router.use(requireAuth('admin'));
router.use('/insights', insightsRoutes);

function todayBounds() {
  const date = todayKey();
  const start = new Date(`${date}T00:00:00+05:30`);
  return { start, end: new Date(start.getTime() + 86400000) };
}

router.get('/dashboard', async (_req, res) => {
  const { start, end } = todayBounds();
  const [groups, pendingStaffApprovals] = await Promise.all([
    Order.aggregate([
      { $match: { placedAt: { $gte: start, $lt: end } } },
      { $group: { _id: { canteen: '$canteenType', source: { $ifNull: ['$orderSource', 'ONLINE'] } }, orders: { $sum: 1 }, amount: { $sum: '$totalAmount' } } }
    ]),
    User.countDocuments({ role: 'staff', approvalStatus: 'PENDING' })
  ]);
  const empty = () => ({ onlineOrders: 0, offlineOrders: 0, onlineAmount: 0, offlineAmount: 0, totalAmount: 0, totalOrders: 0 });
  const summary = empty();
  const canteens = { food: empty(), snacks: empty() };
  for (const group of groups) {
    const target = canteens[group._id.canteen];
    if (!target) continue;
    const source = group._id.source === 'OFFLINE' ? 'offline' : 'online';
    target[`${source}Orders`] += group.orders;
    target[`${source}Amount`] += group.amount;
    target.totalOrders += group.orders;
    target.totalAmount += group.amount;
    summary[`${source}Orders`] += group.orders;
    summary[`${source}Amount`] += group.amount;
    summary.totalOrders += group.orders;
    summary.totalAmount += group.amount;
  }
  res.json({ summary, canteens, pendingStaffApprovals });
});

router.get('/staff', async (req, res) => {
  const status = ['PENDING', 'APPROVED', 'REJECTED'].includes(req.query.status) ? req.query.status : undefined;
  const filter = { role: 'staff', ...(status ? { approvalStatus: status } : {}) };
  const staff = await User.find(filter).select('loginId canteenType approvalStatus createdAt').sort({ createdAt: -1 }).lean();
  res.json({ staff: staff.map(person => ({ ...person, approvalStatus: person.approvalStatus || 'PENDING' })) });
});

router.patch('/staff/:id/approval', async (req, res) => {
  if (!['APPROVED', 'REJECTED'].includes(req.body.approvalStatus)) return res.status(400).json({ message: 'Choose approve or reject.' });
  const staff = await User.findOneAndUpdate({ _id: req.params.id, role: 'staff', approvalStatus: 'PENDING' }, { $set: { approvalStatus: req.body.approvalStatus } }, { returnDocument: 'after' }).select('loginId canteenType approvalStatus createdAt');
  if (!staff) return res.status(404).json({ message: 'Pending staff registration not found.' });
  const io = req.app.get('io');
  io.to('admins').emit('staff:updated');
  io.to(`canteen:${staff.canteenType}`).emit('staff:updated');
  res.json({ staff });
});

router.get('/menu', async (_req, res) => {
  const items = await MenuItem.find().sort({ canteenType: 1, category: 1, name: 1 }).lean();
  res.json({ items });
});

router.post('/menu', async (req, res) => {
  const { name, canteenType, category, price, image = '' } = req.body;
  const categories = canteenType === 'food' ? ['Food'] : ['Puffs', 'Beverages', 'Cake'];
  if (!name?.trim() || !categories.includes(category) || !['food', 'snacks'].includes(canteenType) || !Number.isFinite(Number(price)) || Number(price) < 0) return res.status(400).json({ message: 'Enter an item name, canteen, valid category and price.' });
  try {
    const item = await MenuItem.create({ name: name.trim(), canteenType, category, price: Number(price), image: String(image || '').trim() });
    const date = todayKey();
    await Inventory.updateOne({ menuItemId: item._id, date }, { $setOnInsert: { menuItemId: item._id, date, initialQuantity: 0, availableQuantity: 0, reservedQuantity: 0, soldQuantity: 0 } }, { upsert: true });
    const io = req.app.get('io'); io.to('students').emit('menu:updated'); io.to('admins').emit('menu:updated'); io.to(`canteen:${canteenType}`).emit('menu:updated'); io.to('admins').emit('inventory:updated');
    res.status(201).json({ item });
  } catch (error) { res.status(error.code === 11000 ? 409 : 500).json({ message: error.code === 11000 ? 'That menu item already exists in this canteen.' : 'Could not add the menu item.' }); }
});

router.patch('/menu/:id', async (req, res) => {
  const changes = {};
  if (req.body.name?.trim()) changes.name = req.body.name.trim();
  if (req.body.canteenType !== undefined) changes.canteenType = req.body.canteenType;
  if (req.body.category !== undefined) changes.category = req.body.category;
  if (req.body.price !== undefined) { if (!Number.isFinite(Number(req.body.price)) || Number(req.body.price) < 0) return res.status(400).json({ message: 'Enter a valid price.' }); changes.price = Number(req.body.price); }
  if (req.body.image !== undefined) changes.image = String(req.body.image || '').trim();
  if (req.body.isActive !== undefined) changes.isActive = Boolean(req.body.isActive);
  if ((changes.canteenType === 'food' && changes.category && changes.category !== 'Food' && changes.category !== 'Breakfast') || (changes.canteenType === 'snacks' && changes.category && !['Puffs', 'Beverages', 'Cake'].includes(changes.category))) return res.status(400).json({ message: 'Choose a category that belongs to the selected canteen.' });
  try {
    const item = await MenuItem.findByIdAndUpdate(req.params.id, { $set: changes }, { returnDocument: 'after', runValidators: true });
    if (!item) return res.status(404).json({ message: 'Menu item not found.' });
    const io = req.app.get('io'); io.to('students').emit('menu:updated'); io.to('admins').emit('menu:updated'); io.to('canteen:food').emit('menu:updated'); io.to('canteen:snacks').emit('menu:updated');
    res.json({ item });
  } catch (error) { res.status(error.code === 11000 ? 409 : 400).json({ message: error.code === 11000 ? 'That menu item already exists in this canteen.' : 'Could not update the menu item.' }); }
});

router.get('/stock', async (_req, res) => {
  const date = todayKey();
  const [items, inventory, sessions] = await Promise.all([MenuItem.find().sort({ canteenType: 1, category: 1, name: 1 }).lean(), Inventory.find({ date }).lean(), CanteenSession.find({ date }).lean()]);
  const stock = new Map(inventory.map(row => [String(row.menuItemId), row]));
  const canteenSessions = Object.fromEntries(sessions.map(row => [row.canteenType, canteenIsOpen(row.stockSubmittedAt)]));
  res.json({ canteens: canteenSessions, items: items.map(item => {
    const row = stock.get(String(item._id)); const open = Boolean(canteenSessions[item.canteenType]);
    const availability = !item.isActive ? 'Disabled' : !open ? 'Canteen closed' : (row?.availableQuantity || 0) > 0 ? 'Available' : 'Sold out';
    return { id: item._id, name: item.name, category: item.category, canteenType: item.canteenType, price: item.price, isActive: item.isActive, initialQuantity: row?.initialQuantity || 0, availableQuantity: row?.availableQuantity || 0, reservedQuantity: row?.reservedQuantity || 0, soldQuantity: row?.soldQuantity || 0, availability };
  }) });
});

router.get('/orders', async (req, res) => {
  const { start, end } = todayBounds();
  const filter = { placedAt: { $gte: start, $lt: end } };
  if (['food', 'snacks'].includes(req.query.canteen)) filter.canteenType = req.query.canteen;
  if (req.query.source === 'ONLINE') filter.$or = [{ orderSource: 'ONLINE' }, { orderSource: { $exists: false } }];
  else if (req.query.source === 'OFFLINE') filter.orderSource = 'OFFLINE';
  const orders = await Order.find(filter).sort({ placedAt: -1 }).lean();
  const completed = orders.map(order => ({ ...order, orderSource: order.orderSource || 'ONLINE' }));
  const onlineAmount = completed.filter(order => order.orderSource === 'ONLINE').reduce((sum, order) => sum + order.totalAmount, 0);
  const offlineAmount = completed.filter(order => order.orderSource === 'OFFLINE').reduce((sum, order) => sum + order.totalAmount, 0);
  res.json({ orders: completed, totals: { onlineAmount, offlineAmount, combinedAmount: onlineAmount + offlineAmount } });
});

router.get('/complaints', async (req, res) => {
  const statuses = ['PENDING','IN_REVIEW','RESOLVED'];
  const filter = statuses.includes(req.query.status) ? { status: req.query.status } : {};
  const complaints = await Complaint.find(filter).populate('studentId', 'loginId').populate('orderId', 'token status canteenType totalAmount placedAt').sort({ createdAt: -1 }).lean();
  res.json({ complaints });
});

router.patch('/complaints/:id', async (req, res) => {
  const statuses = ['PENDING','IN_REVIEW','RESOLVED'];
  if (!statuses.includes(req.body.status) || typeof req.body.adminResponse !== 'string' || req.body.adminResponse.length > 2000) return res.status(400).json({ message: 'Choose a valid status and enter a response up to 2000 characters.' });
  const complaint = await Complaint.findByIdAndUpdate(req.params.id, { $set: { status: req.body.status, adminResponse: req.body.adminResponse.trim() } }, { returnDocument: 'after', runValidators: true }).populate('studentId', 'loginId').populate('orderId', 'token status canteenType totalAmount placedAt');
  if (!complaint) return res.status(404).json({ message: 'Complaint not found.' });
  const io = req.app.get('io'); io.to('admins').emit('complaints:updated'); io.to(`student:${complaint.studentId._id}`).emit('complaints:updated');
  res.json({ complaint });
});

export default router;
