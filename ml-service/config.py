import os
from pathlib import Path
from zoneinfo import ZoneInfo
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / 'data'
MODEL_DIR = BASE_DIR / 'models'
DATA_DIR.mkdir(exist_ok=True)
MODEL_DIR.mkdir(exist_ok=True)
load_dotenv(BASE_DIR / '.env')

MONGODB_URI = os.getenv('MONGODB_URI', 'mongodb://127.0.0.1:27017/campus_canteen')
MONGODB_DATABASE = os.getenv('MONGODB_DATABASE', 'campus_canteen')
BUSINESS_TIMEZONE = os.getenv('BUSINESS_TIMEZONE', 'Asia/Kolkata')
TZ = ZoneInfo(BUSINESS_TIMEZONE)
SYNC_INTERVAL_SECONDS = max(5, int(os.getenv('SYNC_INTERVAL_SECONDS', '7')))
SAFETY_BUFFER = max(0.0, float(os.getenv('SAFETY_BUFFER', '0.10')))
PACKING_DELAY_MINUTES = max(1, int(os.getenv('PACKING_DELAY_MINUTES', '8')))

SYNTHETIC_ORDERS = DATA_DIR / 'synthetic_orders.csv'
SYNTHETIC_INVENTORY = DATA_DIR / 'synthetic_inventory.csv'
REAL_ORDERS = DATA_DIR / 'real_orders.json'
REAL_INVENTORY = DATA_DIR / 'real_inventory.csv'
TRAINING_DATASET = DATA_DIR / 'training_dataset.csv'
SYNC_STATE = DATA_DIR / 'sync_state.json'
MODEL_PATH = MODEL_DIR / 'demand_model.json'

FALLBACK_MENU = [
    ('Dosa', 'food', 'Breakfast', 35), ('Idly', 'food', 'Breakfast', 25), ('Poori', 'food', 'Breakfast', 40),
    ('Choola Poori', 'food', 'Breakfast', 50), ('Vada', 'food', 'Breakfast', 20), ('Pongal', 'food', 'Breakfast', 35),
    ('Veg Puffs', 'snacks', 'Puffs', 20), ('Egg Puffs', 'snacks', 'Puffs', 25), ('Chicken Puffs', 'snacks', 'Puffs', 35),
    ('Tea', 'snacks', 'Beverages', 12), ('Coffee', 'snacks', 'Beverages', 18), ('Black Coffee', 'snacks', 'Beverages', 15),
    ('Hot Chocolate', 'snacks', 'Beverages', 35), ('Black Forest', 'snacks', 'Cake', 45), ('Donut', 'snacks', 'Cake', 35),
    ('Sponge Cake', 'snacks', 'Cake', 25)
]
