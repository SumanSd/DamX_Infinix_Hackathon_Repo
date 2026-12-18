"""Generate isolated, reproducible demo history using only the Python standard library."""
import csv
import json
import random
from datetime import datetime, timedelta
from pymongo import MongoClient
from config import FALLBACK_MENU, MONGODB_DATABASE, MONGODB_URI, SYNTHETIC_ORDERS, SYNTHETIC_INVENTORY, TZ

SEED = 46127

def get_menu():
    try:
        client = MongoClient(MONGODB_URI, serverSelectionTimeoutMS=1200, connectTimeoutMS=1200)
        try:
            docs = list(client[MONGODB_DATABASE].menuitems.find({'isActive':True}, {'name':1,'canteenType':1,'category':1,'price':1}))
            if docs: return [{'name':r['name'],'canteen_type':r['canteenType'],'category':r.get('category','Food'),'price':float(r.get('price',0))} for r in docs]
        finally: client.close()
    except Exception as error:
        print(f'MongoDB menu unavailable; using initial menu: {error}')
    return [{'name':n,'canteen_type':c,'category':cat,'price':float(p)} for n,c,cat,p in FALLBACK_MENU]

def weighted_choice(rng, rows, weight):
    weights=[max(.01,weight(row)) for row in rows]
    return rng.choices(rows,weights=weights,k=1)[0]

def generate_dataset():
    rng=random.Random(SEED)
    menu=get_menu()
    today=datetime.now(TZ).date()
    dates=[today-timedelta(days=i) for i in range(40,0,-1)]
    counts=[12]*20+[13]*20
    rng.shuffle(counts)
    orders=[]; sales={}
    number=0
    for day,count in zip(dates,counts):
        for _ in range(count):
            number+=1
            canteen='food' if rng.random()<.58 else 'snacks'
            available=[item for item in menu if item['canteen_type']==canteen] or menu
            hour=rng.randrange(7,20)
            if canteen=='food' and hour in (8,9,10): hour=8
            if canteen=='snacks' and hour in (12,13,16,17): hour=16
            placed=datetime(day.year,day.month,day.day,hour,rng.randrange(60),tzinfo=TZ)
            started=placed+timedelta(minutes=rng.randint(1,4))
            packing=max(2,int(rng.gauss(6 if hour in (8,9,12,13,16,17) else 4.5,1.8)))
            ready=started+timedelta(minutes=packing)
            dispatched=ready+timedelta(minutes=rng.randint(1,8))
            count_items=rng.choices([1,2,3],[.46,.43,.11],k=1)[0]
            chosen=rng.sample(available,min(count_items,len(available)))
            lines=[]
            for item in chosen:
                name=item['name'].lower(); weight=1.0
                if canteen=='food' and any(k in name for k in ('dosa','idly','pongal')) and 7<=hour<=10: weight=2.3
                if canteen=='snacks' and 'puff' in name and 12<=hour<=16: weight=2
                qty=rng.choices([1,2,3],[.72,.23,.05],k=1)[0]
                lines.append({'name':item['name'],'category':item['category'],'quantity':qty,'unitPrice':item['price']})
                key=(day.isoformat(),item['name'],canteen); sales[key]=sales.get(key,0)+qty
            total=sum(line['quantity']*line['unitPrice'] for line in lines)
            orders.append({'order_id':f'SYN-{day:%Y%m%d}-{number:04d}','date':day.isoformat(),'weekday':day.strftime('%A'),'placed_at':placed.isoformat(),
                           'packing_started_at':started.isoformat(),'ready_at':ready.isoformat(),'dispatched_at':dispatched.isoformat(),
                           'canteen_type':canteen,'items':json.dumps(lines,ensure_ascii=False),'total_amount':round(total,2),
                           'order_source':'OFFLINE' if rng.random()<.28 else 'ONLINE','order_status':'dispatched','packing_duration_minutes':packing,'data_source':'SYNTHETIC'})
    inventory=[]
    stock_rng=random.Random(SEED+1)
    for day in dates:
        for item in menu:
            sold=sales.get((day.isoformat(),item['name'],item['canteen_type']),0)
            sold_out=sold>0 and stock_rng.random()<.09
            replenish=0 if sold_out else (stock_rng.randint(4,12) if stock_rng.random()<.06 else 0)
            if sold_out: initial=sold; remaining=0; unmet=stock_rng.randint(1,5)
            else:
                remaining=max(8,stock_rng.randint(8,33)); initial=max(sold+remaining-replenish,stock_rng.randint(36,67)-replenish); remaining=initial+replenish-sold; unmet=0
            inventory.append({'date':day.isoformat(),'menu_item':item['name'],'canteen_type':item['canteen_type'],'initial_stock':initial,'replenished_stock':replenish,
                              'quantity_sold':sold,'remaining_stock':remaining,'sold_out':sold_out,'estimated_unmet_demand':unmet,'unit_price':item['price'],'is_open':True,'data_source':'SYNTHETIC'})
    assert len(orders)==500, f'Expected 500 synthetic orders, got {len(orders)}'
    with SYNTHETIC_ORDERS.open('w',newline='',encoding='utf-8') as file:
        writer=csv.DictWriter(file,fieldnames=list(orders[0])); writer.writeheader(); writer.writerows(orders)
    with SYNTHETIC_INVENTORY.open('w',newline='',encoding='utf-8') as file:
        writer=csv.DictWriter(file,fieldnames=list(inventory[0])); writer.writeheader(); writer.writerows(inventory)
    return {'synthetic_orders':len(orders),'synthetic_inventory_rows':len(inventory),'date_start':dates[0].isoformat(),'date_end':dates[-1].isoformat()}

if __name__=='__main__': print(json.dumps(generate_dataset(),indent=2))
