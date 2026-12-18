import 'dotenv/config';
import 'express-async-errors';
import express from 'express';
import cors from 'cors';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import authRoutes from './routes/auth.js';
import studentRoutes from './routes/student.js';
import staffRoutes from './routes/staff.js';
import adminRoutes from './routes/admin.js';
import { expireReservations } from './services/inventory.js';
import { initializeDatabase } from './services/bootstrap.js';
import { User } from './models/index.js';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: process.env.CLIENT_URL || 'http://localhost:5173' } });
app.set('io', io);
app.use(cors({ origin: process.env.CLIENT_URL || 'http://localhost:5173' }));
app.use(express.json());
app.get('/api/health', (_req, res) => res.json({ ok: true, database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected', transactions: mongoose.connection.client?.topology?.description?.type !== 'Single' }));
app.use('/api/auth', authRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/admin', adminRoutes);
app.use((error, _req, res, _next) => { console.error(error); res.status(500).json({ message: 'Something went wrong. Please try again.' }); });

io.use(async (socket, next) => {
  try {
    socket.user = jwt.verify(socket.handshake.auth?.token || '', process.env.JWT_SECRET || 'dev-secret-change-this');
    if (socket.user.role === 'staff') {
      const staff = await User.findById(socket.user.id).select('role approvalStatus').lean();
      if (!staff || staff.role !== 'staff' || staff.approvalStatus !== 'APPROVED') return next(new Error('Kitchen staff account is not approved.'));
    }
    if (socket.user.role === 'admin') {
      const admin = await User.findById(socket.user.id).select('role').lean();
      if (!admin || admin.role !== 'admin') return next(new Error('Unauthorized'));
    }
    next();
  } catch { next(new Error('Unauthorized')); }
});
io.on('connection', socket => {
  const user = socket.user;
  if (user.role === 'student') { socket.join('students'); socket.join(`student:${user.id}`); }
  if (user.role === 'staff') socket.join(`canteen:${user.canteenType}`);
  if (user.role === 'admin') socket.join('admins');
});

await mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/campus_canteen?replicaSet=rs0');
console.log(`MongoDB connected: ${mongoose.connection.name}`);
await initializeDatabase();
setInterval(() => expireReservations(io).catch(error => console.error('Reservation cleanup:', error.message)), 4000).unref();
const port = process.env.PORT || 4000;
server.listen(port, () => console.log(`Canteen API listening at http://localhost:${port}`));
