# Campus Table

A full-stack university canteen pre-order MVP. Students can browse the Food and Snacks menus, add items to a cart, reserve stock for two minutes at checkout, simulate payment, receive pickup tokens and track orders. Kitchen staff can initialize daily stock, manage their menu and move orders through the pickup queue.

## Requirements

- Node.js 20.19 or newer
- MongoDB Atlas, or a local MongoDB replica set
- MongoDB Compass is useful for viewing and managing the database. Compass is a GUI client; the MongoDB server/Atlas deployment is the database itself.

Multi-item stock reservation uses MongoDB transactions when connected to Atlas or a replica set. A standalone local MongoDB server does not support transactions, so local demo mode uses atomic per-item stock checks and rolls back earlier holds if any cart item cannot be reserved. This prevents overselling; replica set/Atlas is still recommended for transaction guarantees. The sample local URI assumes the replica set is named `rs0`; initialize it once with `mongosh --eval "rs.initiate()"` after starting `mongod` with `--replSet rs0`.

## Setup

1. Copy `backend/.env.example` to `backend/.env` and set `MONGODB_URI` to your Atlas or replica-set connection string. Set a private `JWT_SECRET` too. In MongoDB Atlas, allow your development IP and create a database user.
2. (Optional) Copy `frontend/.env.example` to `frontend/.env` if the API will not run at `http://localhost:4000`.
3. Install the dependencies:

   ```sh
   npm install
   npm install --prefix backend
   npm install --prefix frontend
   ```

4. Seed the initial menu:

   ```sh
   npm run seed --prefix backend
   ```

5. Start both apps from the project root:

   ```sh
   npm run dev
   ```

   The frontend is at `http://localhost:5173` and the API is at `http://localhost:4000`. Alternatively, run `npm run dev --prefix backend` and `npm run dev --prefix frontend` in separate terminals.

The landing page includes an Admin Portal option. For a fresh local database, the idempotent bootstrap creates the initial admin using `ADMIN_USERNAME` and `ADMIN_PASSWORD` from `backend/.env` (defaults: `admin` / `admin123`). Kitchen staff registrations start pending and must be approved in **Staff Approvals** before staff can sign in.

## Demo flow

1. Register a Kitchen Staff account and choose Food or Snacks.
2. Open **Daily Stock**, enter the quantities for today, and submit. Stock entered before 7:00 AM (Asia/Kolkata) becomes orderable at 7:00 AM; stock submitted after 7:00 AM becomes orderable immediately. The two canteens open independently.
3. Register a Student account, browse either menu, add items, and check out. Cart changes alone do not alter inventory. Checkout reserves stock for two minutes; cancelling or expiry releases it.
4. Confirm the simulated payment. A mixed-canteen cart creates one order and unique pickup token per canteen.
5. Use the kitchen **Dashboard** to move each order through its allowed status steps. Student order tracking and inventory changes update live through Socket.IO.

Daily stock starts at zero and does not carry forward. Existing reservations and sold units are protected when staff submit stock again. The initial menu is inserted by the seed script and can be edited in **Manage Menu**.

## MongoDB Compass

Connect Compass to `mongodb://127.0.0.1:27017` and refresh the database list. The app uses the `campus_canteen` database and creates the `menuitems`, `users`, `inventories`, `canteensessions`, `reservations` and `orders` collections from its Mongoose models. Mongoose model definitions live in `backend/src/models/index.js`; Compass displays the stored documents and can optionally apply MongoDB JSON Schema validation. Collections can look empty until you seed the menu, register accounts, submit stock and place orders. Confirmed orders are saved in `campus_canteen.orders`.

## Demand insights service

The admin **Insights** tab uses an optional Python forecasting service. It creates exactly 500 deterministic synthetic historical orders and matching inventory history under `ml-service/data/`; those examples are never inserted into MongoDB. The service uses a small pure-Python Random Forest, so it does not need NumPy, Pandas, or scikit-learn native wheels. It snapshots real orders and inventory from MongoDB read-only, refreshes about every 7 seconds, and retrains when it detects newly placed orders. Forecasts are preliminary until real history accumulates. Remaining stock is reported as a potential wastage signal because the app does not record confirmed food waste.

1. Copy `ml-service/.env.example` to `ml-service/.env` and set the same MongoDB URI/database used by the backend.
2. From `ml-service`, create and activate a Python virtual environment, then install `requirements.txt`.
3. Start the service from `ml-service` with `python -m uvicorn main:app --host 127.0.0.1 --port 8000`.
4. Keep the existing Node and React processes running. The admin Insights tab proxies through `/api/admin/insights`; `ML_SERVICE_URL` in `backend/.env` can point to a different internal service URL.

The Node proxy uses the existing admin authentication. If Python is stopped, the canteen system continues to run and the Insights tab displays an availability message.

## Project layout

```text
frontend/   React + Vite app, Tailwind setup, screens and API client
backend/    Express API, Mongoose models, auth middleware, routes and inventory service
ml-service/ FastAPI demand forecasting and operational analytics service
```
