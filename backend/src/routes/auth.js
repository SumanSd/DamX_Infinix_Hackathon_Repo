import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { User } from '../models/index.js';

const router = Router();
router.post('/register', async (req, res) => {
  try {
    const { loginId, password, role = 'student', canteenType } = req.body;
    if (!loginId?.trim() || !password || password.length < 6) return res.status(400).json({ message: 'Enter your register number or staff ID and a password of at least 6 characters.' });
    if (!['student', 'staff'].includes(role) || (role === 'staff' && !['food', 'snacks'].includes(canteenType))) return res.status(400).json({ message: 'Select a valid account type and canteen.' });
    const user = await User.create({ loginId, passwordHash: await bcrypt.hash(password, 10), role, canteenType: role === 'staff' ? canteenType : null, ...(role === 'staff' ? { approvalStatus: 'PENDING' } : {}) });
    if (role === 'staff') {
      req.app.get('io').to('admins').emit('staff:registered');
      return res.status(202).json({ approvalStatus: user.approvalStatus, message: 'Your registration has been submitted. Please wait for admin approval.' });
    }
    const safe = { id: user._id, loginId: user.loginId, role: user.role, canteenType: user.canteenType };
    res.status(201).json({ user: safe, token: jwt.sign(safe, process.env.JWT_SECRET || 'dev-secret-change-this', { expiresIn: '7d' }) });
  } catch (error) {
    res.status(error.code === 11000 ? 409 : 500).json({ message: error.code === 11000 ? 'That ID is already registered.' : 'Could not create the account.' });
  }
});

router.post('/login', async (req, res) => {
  const user = await User.findOne({ loginId: req.body.loginId?.trim().toUpperCase() });
  if (!user || !(await bcrypt.compare(req.body.password || '', user.passwordHash))) return res.status(401).json({ message: 'ID or password is incorrect.' });
  if (user.role === 'staff' && user.approvalStatus !== 'APPROVED') {
    if (user.approvalStatus === 'REJECTED') return res.status(403).json({ message: 'Your registration has been rejected. Please contact the administrator.' });
    return res.status(403).json({ message: 'Your account is awaiting admin approval.' });
  }
  const safe = { id: user._id, loginId: user.loginId, role: user.role, canteenType: user.canteenType };
  res.json({ user: safe, token: jwt.sign(safe, process.env.JWT_SECRET || 'dev-secret-change-this', { expiresIn: '7d' }) });
});
export default router;
