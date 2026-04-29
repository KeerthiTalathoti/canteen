import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import cors from 'cors';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { MongoMemoryServer } from 'mongodb-memory-server';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

// Middleware
app.use(express.json());
app.use(cors({
  origin: process.env.CORS_ORIGIN || ['http://localhost:5173', 'http://localhost:5174', 'http://localhost:5175', 'http://localhost:3000'],
  credentials: true
}));

// Auth middleware
const authMiddleware = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token provided' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
};

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user?.role || !roles.includes(req.user.role)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  return next();
};

// MongoDB Connection with resilient fallback
async function connectWithFallback() {
  let memoryServer;
  let mongoUri = (process.env.MONGO_URI || process.env.MONGO_URL || '')
    .toString()
    .trim()
    .replace(/\s+/g, '');

  if (!mongoUri) {
    mongoUri = 'mongodb://127.0.0.1:27017/food-app';
  }

  if (!/^mongodb(\+srv)?:\/\//i.test(mongoUri)) {
    mongoUri = mongoUri.replace(/^[a-zA-Z0-9+-]+:\/\//g, 'mongodb://');
  }

  try {
    await mongoose.connect(mongoUri);
    console.log('✓ Connected to MongoDB:', mongoUri);
  } catch (error) {
    console.error('⚠ Primary MongoDB connection failed. Trying in-memory MongoDB...');
    console.error('Error:', error.message);

    try {
      memoryServer = await MongoMemoryServer.create({
        instance: { dbName: 'food-app-dev' }
      });
      const memoryUri = memoryServer.getUri();
      await mongoose.connect(memoryUri);
      console.log('✓ Connected to in-memory MongoDB fallback:', memoryUri);
    } catch (memoryError) {
      console.error('✗ In-memory MongoDB fallback failed. Running in offline mode.');
      console.error('Error:', memoryError.message);
    }
  }
}

connectWithFallback();

const makeOrderQrPayload = (order) => {
  const payload = {
    type: 'food-order',
    orderId: order._id.toString(),
    userId: order.userId.toString(),
    orderNumber: order.orderNumber,
    issuedAt: new Date().toISOString()
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `FOODAPP:${encoded}`;
};

const parseOrderQrPayload = (rawValue = '') => {
  if (rawValue.startsWith('FOODAPP:')) {
    const encoded = rawValue.slice('FOODAPP:'.length);
    const decoded = Buffer.from(encoded, 'base64url').toString('utf-8');
    const payload = JSON.parse(decoded);
    if (payload?.type !== 'food-order' || !payload?.orderId) {
      throw new Error('Invalid QR payload');
    }
    return payload;
  }

  // Backward compatibility with legacy ORDER-{orderId}-{userId} format
  if (rawValue.startsWith('ORDER-')) {
    const parts = rawValue.split('-');
    return { type: 'food-order', orderId: parts[1], userId: parts[2] };
  }

  throw new Error('Unsupported QR format');
};

// User Schema with roles
const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, lowercase: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  role: { type: String, enum: ['student', 'canteen', 'ngo', 'volunteer', 'admin'], default: 'student' },
  fullName: String,
  phone: String,
  points: { type: Number, default: 0 },
  totalOrders: { type: Number, default: 0 },
  totalDonations: { type: Number, default: 0 },
  badges: [String],
  createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', userSchema);

// Order Schema
const orderSchema = new mongoose.Schema({
  orderNumber: { type: String, unique: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  items: [{ itemId: Number, name: String, quantity: Number, price: Number }],
  totalAmount: { type: Number, required: true },
  orderStatus: { type: String, enum: ['placed', 'confirmed', 'ready', 'picked_up', 'cancelled'], default: 'placed' },
  paymentStatus: { type: String, enum: ['pending', 'completed', 'failed'], default: 'pending' },
  pickupSlot: String,
  qrCode: String,
  createdAt: { type: Date, default: Date.now },
  expiresAt: Date
});

const Order = mongoose.model('Order', orderSchema);

// ==================== AUTH ROUTES ====================

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { username, email, password, fullName, role } = req.body;
    if (!username || !email || !password) return res.status(400).json({ error: 'Missing required fields' });

    const existingUser = await User.findOne({ $or: [{ username }, { email }] });
    if (existingUser) return res.status(409).json({ error: 'User already exists' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = new User({ username, email, password: hashedPassword, fullName, role: role || 'student' });
    await user.save();

    const token = jwt.sign({ userId: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ message: 'User created successfully', token, userId: user._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const user = await User.findOne({ $or: [{ email }, { username: email }] });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign({ userId: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({
      message: 'Login successful',
      token,
      user: {
        id: user._id,
        username: user.username,
        fullName: user.fullName || user.username,
        email: user.email,
        role: user.role,
        phone: user.phone || ''
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/profile', authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select('-password');
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Legacy routes for compatibility
app.post('/signup', async (req, res) => {
  const { username, password } = req.body;
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = new User({ username, email: `${username}@app.local`, password: hashedPassword });
    await newUser.save();
    const token = jwt.sign({ userId: newUser._id }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ message: 'User created successfully', token });
  } catch {
    res.status(500).json({ error: 'Error creating user' });
  }
});

app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const user = await User.findOne({ $or: [{ username }, { email: username }] });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) return res.status(401).json({ error: 'Invalid credentials' });

    const token = jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: '7d' });
    res.status(200).json({ message: 'Login successful', token });
  } catch {
    res.status(500).json({ error: 'Error logging in' });
  }
});

// ==================== ORDER ROUTES ====================

app.post('/api/orders', authMiddleware, async (req, res) => {
  try {
    const { items, totalAmount, pickupSlot } = req.body;
    const order = new Order({
      userId: req.user.userId,
      items,
      totalAmount,
      pickupSlot,
      expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000)
    });

    order.orderNumber = `ORD-${Date.now().toString().slice(-8)}-${Math.floor(Math.random() * 900 + 100)}`;
    const qrData = makeOrderQrPayload(order);
    order.qrCode = await QRCode.toDataURL(qrData, {
      errorCorrectionLevel: 'H',
      width: 360,
      margin: 2
    });
    await order.save();

    res.status(201).json({ message: 'Order created successfully', order });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/orders', authMiddleware, async (req, res) => {
  try {
    const orders = await Order.find({ userId: req.user.userId }).sort({ createdAt: -1 });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/scan-order', authMiddleware, requireRole('admin'), async (req, res) => {
  try {
    const { qrText } = req.body;
    if (!qrText) {
      return res.status(400).json({ error: 'qrText is required' });
    }

    const parsed = parseOrderQrPayload(qrText);
    const order = await Order.findById(parsed.orderId).populate('userId', 'username fullName email phone role');
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    return res.json({
      message: 'QR verified successfully',
      order: {
        id: order._id,
        orderNumber: order.orderNumber,
        items: order.items,
        totalAmount: order.totalAmount,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        pickupSlot: order.pickupSlot,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt
      },
      person: {
        id: order.userId?._id,
        username: order.userId?.username,
        fullName: order.userId?.fullName || order.userId?.username,
        email: order.userId?.email,
        phone: order.userId?.phone || '',
        role: order.userId?.role
      }
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || 'Invalid QR' });
  }
});

app.patch('/api/admin/orders/:id/pickup', authMiddleware, requireRole('admin'), async (req, res) => {
  try {
    const order = await Order.findByIdAndUpdate(
      req.params.id,
      { orderStatus: 'picked_up' },
      { new: true }
    ).populate('userId', 'username fullName email phone role');

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    return res.json({ message: 'Order marked as picked up', order });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/orders', authMiddleware, requireRole('admin'), async (req, res) => {
  try {
    const orders = await Order.find()
      .populate('userId', 'username fullName email phone role')
      .sort({ createdAt: -1 })
      .limit(100);
    return res.json(orders);
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// ==================== MENU ROUTES ====================

app.get('/api/menu', (req, res) => {
  const menu = [
    { id: 1, name: "Classic Veg Thali", price: 60, image: "https://images.unsplash.com/photo-1546833999-b9f581a1996d?auto=format&fit=crop&q=80&w=400" },
    { id: 2, name: "Paneer Butter Masala", price: 85, image: "https://images.unsplash.com/photo-1631452180519-c014fe946bc7?auto=format&fit=crop&q=80&w=400" },
    { id: 3, name: "Chicken Biryani", price: 120, image: "https://images.unsplash.com/photo-1563379091339-03b21bc4a4f8?auto=format&fit=crop&q=80&w=400" },
    { id: 4, name: "Healthy Salad Bowl", price: 50, image: "https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&q=80&w=400" }
  ];
  res.json(menu);
});

// ==================== DONATION ROUTES (Phase 4) ====================

// Donation Schema
const donationSchema = new mongoose.Schema({
  donorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  ngoId: mongoose.Schema.Types.ObjectId,
  volunteerId: mongoose.Schema.Types.ObjectId,
  foodName: { type: String, required: true },
  quantity: { type: Number, required: true },
  description: String,
  dietaryInfo: String,
  expiryTime: Date,
  pickupLocation: String,
  foodImage: String,
  status: { type: String, enum: ['available', 'claimed', 'in_transit', 'delivered', 'expired', 'cancelled'], default: 'available' },
  carbonFootprintSaved: { type: Number, default: 0 },
  estimatedMealsSaved: { type: Number, default: 1 },
  createdAt: { type: Date, default: Date.now },
  claimedAt: Date,
  deliveredAt: Date
});

const Donation = mongoose.model('Donation', donationSchema);

const ensureDefaultAdmin = async () => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return;
    }
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@example.com';
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
    const existing = await User.findOne({ email: adminEmail });
    if (existing) {
      return;
    }

    const hashedPassword = await bcrypt.hash(adminPassword, 10);
    const adminUser = new User({
      username: 'admin',
      email: adminEmail,
      password: hashedPassword,
      fullName: 'System Admin',
      role: 'admin'
    });
    await adminUser.save();
    console.log(`✓ Default admin created: ${adminEmail}`);
  } catch (error) {
    console.error('Failed to create default admin:', error.message);
  }
};

app.post('/api/donations', authMiddleware, async (req, res) => {
  try {
    const { foodName, quantity, description, dietaryInfo, expiryTime, pickupLocation, foodImage } = req.body;
    if (!foodName || !quantity) return res.status(400).json({ error: 'Food name and quantity required' });

    const donation = new Donation({
      donorId: req.user.userId,
      foodName,
      quantity,
      description,
      dietaryInfo,
      expiryTime: new Date(expiryTime),
      pickupLocation,
      foodImage,
      estimatedMealsSaved: quantity,
      carbonFootprintSaved: quantity * 2.5
    });

    await donation.save();
    await User.findByIdAndUpdate(req.user.userId, { $inc: { points: 50, totalDonations: 1 } });

    res.status(201).json({ message: 'Donation posted successfully', donation });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/donations/available', async (req, res) => {
  try {
    const donations = await Donation.find({ status: 'available' })
      .populate('donorId', 'fullName')
      .sort({ createdAt: -1 });
    res.json(donations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/donations/my', authMiddleware, async (req, res) => {
  try {
    const donations = await Donation.find({ donorId: req.user.userId }).sort({ createdAt: -1 });
    res.json(donations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.patch('/api/donations/:id/claim', authMiddleware, async (req, res) => {
  try {
    const donation = await Donation.findByIdAndUpdate(
      req.params.id,
      { status: 'claimed', ngoId: req.body.ngoId, claimedAt: new Date() },
      { new: true }
    );
    await User.findByIdAndUpdate(req.user.userId, { $inc: { points: 25 } });
    res.json({ message: 'Donation claimed', donation });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.patch('/api/donations/:id/deliver', authMiddleware, async (req, res) => {
  try {
    const donation = await Donation.findByIdAndUpdate(
      req.params.id,
      { status: 'delivered', volunteerId: req.user.userId, deliveredAt: new Date() },
      { new: true }
    );
    await User.findByIdAndUpdate(req.user.userId, { $inc: { points: 100 } });
    res.json({ message: 'Donation delivered', donation });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== GAMIFICATION ROUTES (Phase 6) ====================

const BADGES = {
  'first-order': { name: 'First Order', icon: '🎯' },
  'generous-donor': { name: 'Generous Donor', icon: '🤝' },
  'super-volunteer': { name: 'Super Volunteer', icon: '⚡' },
  'eco-warrior': { name: 'Eco Warrior', icon: '🌱' },
  'meal-saver': { name: 'Meal Saver', icon: '🍽️' },
  'community-hero': { name: 'Community Hero', icon: '🦸' }
};

app.get('/api/leaderboard', async (req, res) => {
  try {
    const topUsers = await User.find()
      .select('username fullName points totalOrders totalDonations')
      .sort({ points: -1 })
      .limit(50);
    res.json(topUsers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get user stats - with optional userId parameter
const getUserStatsHandler = async (req, res) => {
  try {
    const userId = req.params.userId || req.user.userId;
    const user = await User.findById(userId).select('-password');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const userOrders = await Order.find({ userId });
    const userDonations = await Donation.find({ donorId: userId });
    const mealsSaved = userDonations.reduce((sum, d) => sum + (d.estimatedMealsSaved || 0), 0);
    const carbonSaved = userDonations.reduce((sum, d) => sum + (d.carbonFootprintSaved || 0), 0);

    res.json({
      user: { username: user.username, role: user.role, points: user.points },
      stats: {
        totalOrders: userOrders.length,
        totalDonations: user.totalDonations,
        mealsSaved,
        carbonSavedKg: carbonSaved.toFixed(2),
        badges: ['first-order', 'generous-donor'],
        rank: await User.countDocuments({ points: { $gt: user.points } }) + 1
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

app.get('/api/user/stats', authMiddleware, getUserStatsHandler);
app.get('/api/user/stats/:userId', authMiddleware, getUserStatsHandler);

app.get('/api/badges', (req, res) => {
  res.json(BADGES);
});

// ==================== ANALYTICS ROUTES (Phase 5) ====================

app.get('/api/analytics/dashboard', authMiddleware, async (req, res) => {
  try {
    const totalUsers = await User.countDocuments();
    const totalOrders = await Order.countDocuments();
    const totalDonations = await Donation.countDocuments();

    const allOrders = await Order.find({ orderStatus: 'picked_up' });
    const totalRevenue = allOrders.reduce((sum, o) => sum + o.totalAmount, 0);

    const allDonations = await Donation.find();
    const mealsSaved = allDonations.reduce((sum, d) => sum + (d.estimatedMealsSaved || 0), 0);
    const carbonSaved = allDonations.reduce((sum, d) => sum + (d.carbonFootprintSaved || 0), 0);

    const topDonors = await User.find()
      .select('username fullName totalDonations')
      .sort({ totalDonations: -1 })
      .limit(5);

    const donationsByStatus = {
      available: await Donation.countDocuments({ status: 'available' }),
      claimed: await Donation.countDocuments({ status: 'claimed' }),
      delivered: await Donation.countDocuments({ status: 'delivered' })
    };

    res.json({
      kpis: {
        totalUsers,
        totalOrders,
        totalDonations,
        totalRevenue,
        mealsSaved,
        carbonSavedKg: carbonSaved.toFixed(2)
      },
      topDonors,
      donationsByStatus,
      timestamp: new Date()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/user', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const user = await User.findById(userId);

    const userOrders = await Order.find({ userId });
    const userDonations = await Donation.find({ donorId: userId });

    const spent = userOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    const mealsSaved = userDonations.reduce((sum, d) => sum + (d.estimatedMealsSaved || 0), 0);

    res.json({
      user: user.username,
      orders: userOrders.length,
      donations: user.totalDonations,
      spent,
      mealsSaved,
      points: user.points
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== HEALTH CHECK ====================

app.get('/health', (req, res) => {
  res.json({ status: 'healthy', db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected' });
});

// Start Server
app.listen(PORT, () => {
  console.log(`\n🚀 Server running on port ${PORT}`);
  console.log(`📍 Health: http://localhost:${PORT}/health`);
  console.log(`🔐 Auth: /api/auth/*`);
  console.log(`📦 Orders: /api/orders/*`);
  console.log(`🍽️  Menu: /api/menu`);
  console.log(`🤝 Donations: /api/donations/*`);
  console.log(`🎯 Gamification: /api/leaderboard, /api/badges`);
  console.log(`📊 Analytics: /api/analytics/*\n`);
  ensureDefaultAdmin();
});