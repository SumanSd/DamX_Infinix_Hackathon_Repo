import 'dotenv/config';
import mongoose from 'mongoose';
import { MenuItem } from './models/index.js';
import { initializeDatabase } from './services/bootstrap.js';

const items = [
  ...[['Dosa','Breakfast',35],['Idly','Breakfast',25],['Poori','Breakfast',40],['Choola Poori','Breakfast',50],['Vada','Breakfast',20],['Pongal','Breakfast',35]].map(([name,category,price]) => ({ name, category, price, canteenType: 'food' })),
  ...[['Veg Puffs','Puffs',20],['Egg Puffs','Puffs',25],['Chicken Puffs','Puffs',35],['Tea','Beverages',12],['Coffee','Beverages',18],['Black Coffee','Beverages',15],['Hot Chocolate','Beverages',35],['Black Forest','Cake',45],['Donut','Cake',35],['Sponge Cake','Cake',25]].map(([name,category,price]) => ({ name, category, price, canteenType: 'snacks' }))
];
try {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/campus_canteen?replicaSet=rs0');
  await initializeDatabase();
  for (const item of items) await MenuItem.updateOne({ canteenType: item.canteenType, name: item.name }, { $setOnInsert: item }, { upsert: true });
  console.log(`Seeded ${items.length} canteen menu items.`);
} finally { await mongoose.disconnect(); }
