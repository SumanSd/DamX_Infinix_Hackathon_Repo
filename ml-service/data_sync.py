"""Read-only MongoDB snapshots and atomic local CSV/JSON persistence."""
import csv
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from pymongo import MongoClient
from config import MONGODB_DATABASE,MONGODB_URI,REAL_INVENTORY,REAL_ORDERS,SYNC_STATE,TZ,TRAINING_DATASET,SYNTHETIC_INVENTORY

def _client(): return MongoClient(MONGODB_URI,serverSelectionTimeoutMS=2200,connectTimeoutMS=2200)
def _as_local(value):
    if value is None:return None
    if isinstance(value,str):
        try:value=datetime.fromisoformat(value.replace('Z','+00:00'))
        except ValueError:return None
    if value.tzinfo is None:value=value.replace(tzinfo=timezone.utc)
    return value.astimezone(TZ).isoformat()
def _atomic_json(path:Path,data):
    temp=path.with_suffix(path.suffix+'.tmp');temp.write_text(json.dumps(data,ensure_ascii=False,indent=2,default=str),encoding='utf-8');os.replace(temp,path)
def _write_csv(path,rows,fields):
    temp=path.with_suffix(path.suffix+'.tmp')
    with temp.open('w',newline='',encoding='utf-8') as file:
        writer=csv.DictWriter(file,fieldnames=fields,extrasaction='ignore');writer.writeheader();writer.writerows(rows)
    os.replace(temp,path)
def _read_csv(path):
    if not path.exists():return []
    try:
        with path.open(newline='',encoding='utf-8') as file:return list(csv.DictReader(file))
    except (OSError,csv.Error):return []
def read_real_orders():
    try:return json.loads(REAL_ORDERS.read_text(encoding='utf-8')) if REAL_ORDERS.exists() else []
    except (json.JSONDecodeError,OSError):return []
def read_sync_state():
    try:return json.loads(SYNC_STATE.read_text(encoding='utf-8')) if SYNC_STATE.exists() else {}
    except (json.JSONDecodeError,OSError):return {}

def sync_real_data():
    client=_client()
    try:
        db=client[MONGODB_DATABASE];client.admin.command('ping')
        menus=list(db.menuitems.find({}, {'name':1,'canteenType':1,'category':1,'price':1}));menu_by_id={str(x['_id']):x for x in menus}
        orders=[]
        for order in db.orders.find({}).sort('placedAt',1):
            source=str(order.get('orderSource') or 'ONLINE').upper();status=str(order.get('status') or '').lower()
            if source not in ('ONLINE','OFFLINE') or status not in ('placed','packing','ready_takeaway','ready_dining','dispatched'):continue
            lines=[]
            for line in order.get('items',[]):
                mid=str(line.get('menuItemId') or '');menu=menu_by_id.get(mid,{})
                lines.append({'menu_item_id':mid,'name':line.get('name') or menu.get('name') or 'Unknown item','canteen_type':line.get('canteenType') or menu.get('canteenType') or order.get('canteenType'),
                              'category':line.get('category') or menu.get('category',''),'quantity':int(line.get('quantity') or 0),'unit_price':float(line.get('unitPrice') or menu.get('price') or 0)})
            placed=_as_local(order.get('placedAt'))
            orders.append({'order_id':str(order['_id']),'date':placed[:10] if placed else '', 'placed_at':placed,'packing_started_at':_as_local(order.get('packingStartedAt')),
                           'ready_at':_as_local(order.get('readyAt')),'dispatched_at':_as_local(order.get('dispatchedAt')),'canteen_type':order.get('canteenType'),'items':lines,
                           'total_amount':float(order.get('totalAmount') or 0),'order_source':source,'order_status':status,'data_source':'REAL'})
        sessions=list(db.canteensessions.find({'stockSubmittedAt':{'$ne':None}},{'date':1,'canteenType':1}));open_days={(str(x.get('date')),x.get('canteenType')) for x in sessions}
        inventory=[]
        for row in db.inventories.find({}):
            menu=menu_by_id.get(str(row.get('menuItemId')),{ });canteen=menu.get('canteenType');day=str(row.get('date') or '')
            if not canteen or (day,canteen) not in open_days:continue
            initial=int(row.get('initialQuantity') or 0);available=int(row.get('availableQuantity') or 0);reserved=int(row.get('reservedQuantity') or 0);sold=int(row.get('soldQuantity') or 0)
            inventory.append({'date':day,'menu_item':menu.get('name',str(row.get('menuItemId'))),'menu_item_id':str(row.get('menuItemId')),'canteen_type':canteen,
                              'initial_stock':initial,'replenished_stock':0,'quantity_sold':sold,'remaining_stock':available+reserved,'reserved_stock':reserved,
                              'sold_out':sold>0 and available==0 and reserved==0,'estimated_unmet_demand':0,'unit_price':float(menu.get('price') or 0),'is_open':True,'data_source':'REAL','total_stock_recorded':initial})
        fields=['date','menu_item','menu_item_id','canteen_type','initial_stock','replenished_stock','quantity_sold','remaining_stock','reserved_stock','sold_out','estimated_unmet_demand','unit_price','is_open','data_source','total_stock_recorded']
        _write_csv(REAL_INVENTORY,inventory,fields)
        old=read_real_orders();old_by_id={x['order_id']:x for x in old};new_ids={x['order_id'] for x in orders}-set(old_by_id)
        changed={x['order_id'] for x in orders if x['order_id'] in old_by_id and x!=old_by_id[x['order_id']]}
        _atomic_json(REAL_ORDERS,orders);previous=read_sync_state();now=datetime.now(TZ).isoformat()
        state={'last_sync_at':now,'real_order_count':len(orders),'new_orders_detected':len(new_ids),'status_updates_detected':len(changed),'synthetic_order_count':500,'database_connected':True}
        _atomic_json(SYNC_STATE,state);rebuild_training_dataset();return {**state,'new_order_ids':sorted(new_ids),'changed_order_ids':sorted(changed),'first_sync':not bool(previous)}
    finally:client.close()

def rebuild_training_dataset():
    fields=['date','menu_item','menu_item_id','canteen_type','initial_stock','replenished_stock','quantity_sold','remaining_stock','sold_out','estimated_unmet_demand','unit_price','is_open','data_source']
    rows=_read_csv(SYNTHETIC_INVENTORY)+_read_csv(REAL_INVENTORY)
    rows.sort(key=lambda r:(r.get('date',''),r.get('data_source',''),r.get('menu_item','')))
    _write_csv(TRAINING_DATASET,rows,fields)

def get_live_stock():
    client=_client()
    try:
        db=client[MONGODB_DATABASE];today=datetime.now(TZ).date().isoformat()
        menu=list(db.menuitems.find({}, {'name':1,'canteenType':1,'category':1,'price':1,'isActive':1}));inventory=list(db.inventories.find({'date':today}));sessions=list(db.canteensessions.find({'date':today}))
        inv={str(x['menuItemId']):x for x in inventory};submitted={x['canteenType']:bool(x.get('stockSubmittedAt')) for x in sessions};out=[]
        for item in menu:
            row=inv.get(str(item['_id']),{})
            out.append({'id':str(item['_id']),'name':item['name'],'canteen_type':item['canteenType'],'category':item.get('category',''),'price':float(item.get('price') or 0),
                        'is_active':bool(item.get('isActive',True)),'initial_stock':int(row.get('initialQuantity') or 0),'available_quantity':int(row.get('availableQuantity') or 0),
                        'reserved_quantity':int(row.get('reservedQuantity') or 0),'sold_quantity':int(row.get('soldQuantity') or 0),'canteen_submitted':submitted.get(item['canteenType'],False)})
        return out
    finally:client.close()

def get_current_menu():
    client=_client()
    try:
        docs=list(client[MONGODB_DATABASE].menuitems.find({'isActive':True},{'name':1,'canteenType':1,'category':1,'price':1}))
        if docs:return [{'name':r['name'],'canteen_type':r['canteenType'],'category':r.get('category',''),'price':float(r.get('price') or 0)} for r in docs]
    except Exception:pass
    finally:client.close()
    from config import FALLBACK_MENU
    return [{'name':n,'canteen_type':c,'category':cat,'price':float(p)} for n,c,cat,p in FALLBACK_MENU]
