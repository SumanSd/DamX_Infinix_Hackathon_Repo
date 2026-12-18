import jwt from 'jsonwebtoken';
import { User } from '../models/index.js';

export function requireAuth(role) {
  return async (req, res, next) => {
    try {
      const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
      if (!token) return res.status(401).json({ message: 'Please sign in to continue.' });
      req.user = jwt.verify(token, process.env.JWT_SECRET || 'dev-secret-change-this');
      if (role && req.user.role !== role) return res.status(403).json({ message: 'You do not have access to this page.' });
      if (req.user.role === 'staff') {
        const staff = await User.findById(req.user.id).select('role approvalStatus').lean();
        if (!staff || staff.role !== 'staff' || staff.approvalStatus !== 'APPROVED') return res.status(403).json({ message: 'Your account is not approved for kitchen access.' });
      }
      if (req.user.role === 'admin') {
        const admin = await User.findById(req.user.id).select('role').lean();
        if (!admin || admin.role !== 'admin') return res.status(403).json({ message: 'Admin access is not available for this account.' });
      }
      next();
    } catch { return res.status(401).json({ message: 'Your session expired. Please sign in again.' }); }
  };
}
