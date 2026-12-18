import csv
import json
from collections import Counter,defaultdict
from datetime import datetime
from statistics import mean
from config import PACKING_DELAY_MINUTES,SYNTHETIC_ORDERS,SYNTHETIC_INVENTORY,REAL_INVENTORY,TZ,TRAINING_DATASET,MODEL_PATH
from data_sync import get_live_stock,read_real_orders,read_sync_state
from predictions import forecast_for_date
from train_model import read_training_data,load_model

def _parse_time(value):
    if not value:return None
    try:
        parsed=datetime.fromisoformat(str(value).replace('Z','+00:00'))
        if parsed.tzinfo is None:parsed=parsed.replace(tzinfo=TZ)
        return parsed.astimezone(TZ)
    except (ValueError,TypeError):return None

def all_orders():
    orders=read_real_orders()
    try:
        with SYNTHETIC_ORDERS.open(newline='',encoding='utf-8') as file:rows=list(csv.DictReader(file))
        for row in rows:
            try:items=json.loads(row.get('items') or '[]')
            except (json.JSONDecodeError,TypeError):items=[]
            orders.append({'order_id':row.get('order_id'),'token':'','date':row.get('date'),'placed_at':row.get('placed_at'),'packing_started_at':row.get('packing_started_at'),
                           'ready_at':row.get('ready_at'),'dispatched_at':row.get('dispatched_at'),'canteen_type':row.get('canteen_type'),'items':items,'total_amount':float(row.get('total_amount') or 0),
                           'order_source':row.get('order_source','ONLINE'),'order_status':row.get('order_status','dispatched'),'data_source':'SYNTHETIC','packing_duration_minutes':float(row.get('packing_duration_minutes') or 0)})
    except (OSError,csv.Error):pass
    return orders

def packing_analytics(now=None):
    now=now or datetime.now(TZ);orders=all_orders();completed=[];active=[]
    for order in orders:
        source=order.get('data_source','REAL');placed=_parse_time(order.get('placed_at'));started=_parse_time(order.get('packing_started_at'));ready=_parse_time(order.get('ready_at'));dispatched=_parse_time(order.get('dispatched_at'))
        if order.get('order_status')=='packing' and source=='REAL' and started:
            active.append({'order_id':order.get('order_id'),'token':order.get('token',''),'canteen_type':order.get('canteen_type'),'items':order.get('items',[]),
                           'packing_started_at':started.isoformat(),'minutes_in_packing':round(max(0,(now-started).total_seconds()/60),1),'data_source':'REAL'})
        if source=='SYNTHETIC' and order.get('packing_duration_minutes'):
            packing=float(order['packing_duration_minutes'])
        elif started and ready:packing=max(0,(ready-started).total_seconds()/60)
        else:continue
        completed.append({'order':order,'packing_minutes':packing,'wait_before':max(0,(started-placed).total_seconds()/60) if started and placed else None,
                          'wait_after':max(0,(dispatched-ready).total_seconds()/60) if dispatched and ready else None,
                          'total':max(0,(dispatched-placed).total_seconds()/60) if dispatched and placed else None,'hour':placed.hour if placed else None})
    by_canteen={}
    for canteen in ('food','snacks'):
        values=[x['packing_minutes'] for x in completed if x['order'].get('canteen_type')==canteen]
        by_canteen[canteen]={'average_packing_minutes':round(mean(values),1) if values else None,'completed_orders_with_timestamps':len(values)}
    base=[x['packing_minutes'] for x in completed];average=mean(base) if base else float(PACKING_DELAY_MINUTES);delayed=[]
    for row in active:
        expected=by_canteen.get(row['canteen_type'],{}).get('average_packing_minutes') or average;threshold=max(PACKING_DELAY_MINUTES,expected*1.5)
        if row['minutes_in_packing']>threshold:row.update({'expected_packing_minutes':round(expected,1),'delay_minutes':round(row['minutes_in_packing']-expected,1),'delay_severity':'HIGH' if row['minutes_in_packing']>threshold*1.6 else 'MEDIUM'});delayed.append(row)
    item=defaultdict(list);delay_hours=Counter()
    for x in completed:
        for line in x['order'].get('items',[]):item[line.get('name','Unknown item')].append(x['packing_minutes'])
        if x['hour'] is not None and x['packing_minutes']>max(PACKING_DELAY_MINUTES,average*1.5):delay_hours[x['hour']]+=1
    associations=sorted([{'item':name,'orders':len(vals),'average_packing_minutes':round(mean(vals),1),'delayed_orders':sum(v>max(PACKING_DELAY_MINUTES,average*1.5) for v in vals)} for name,vals in item.items()],key=lambda x:x['average_packing_minutes'],reverse=True)
    before=[x['wait_before'] for x in completed if x['wait_before'] is not None];after=[x['wait_after'] for x in completed if x['wait_after'] is not None];total=[x['total'] for x in completed if x['total'] is not None]
    longest=max(by_canteen,key=lambda c:by_canteen[c]['average_packing_minutes'] or 0)
    return {'completed_orders_with_valid_timestamps':len(completed),'orders_without_valid_packing_timestamps':sum(o.get('data_source')=='REAL' and o.get('order_status')=='dispatched' and not(o.get('packing_started_at') and o.get('ready_at')) for o in orders),
            'average_packing_minutes':round(mean(base),1) if base else None,'average_wait_before_packing_minutes':round(mean(before),1) if before else None,
            'average_wait_after_ready_minutes':round(mean(after),1) if after else None,'average_total_fulfillment_minutes':round(mean(total),1) if total else None,
            'by_canteen':by_canteen,'canteen_with_longest_average':longest if by_canteen[longest]['average_packing_minutes'] is not None else None,
            'item_associations':associations[:8],'active_delayed_orders':delayed,'delay_counts_by_hour':[{'hour':h,'delayed_orders':n} for h,n in sorted(delay_hours.items())]}

def peak_hour_analytics():
    orders=all_orders();hours=Counter();canteen_hours={c:Counter() for c in ('food','snacks')};weekdays=Counter();sources=Counter()
    for order in orders:
        placed=_parse_time(order.get('placed_at'))
        if not placed:continue
        h=placed.hour;hours[h]+=1;sources[order.get('data_source','REAL')]+=1;weekdays[(placed.weekday(),placed.strftime('%A'))]+=1
        if order.get('canteen_type') in canteen_hours:canteen_hours[order['canteen_type']][h]+=1
    active_hours=range(7,20);by_hour=[{'hour':h,'orders':hours[h],'real_orders':sum(1 for o in orders if _parse_time(o.get('placed_at')) and _parse_time(o.get('placed_at')).hour==h and o.get('data_source','REAL')=='REAL'),
                                       'synthetic_orders':sum(1 for o in orders if _parse_time(o.get('placed_at')) and _parse_time(o.get('placed_at')).hour==h and o.get('data_source')=='SYNTHETIC')} for h in active_hours]
    total=sum(hours[h] for h in active_hours);busiest=max(active_hours,key=lambda h:hours[h]);least=min(active_hours,key=lambda h:hours[h])
    by_canteen={c:{'busiest_hour':max(active_hours,key=lambda h:canteen_hours[c][h]) if sum(canteen_hours[c].values()) else None,'by_hour':[{'hour':h,'orders':canteen_hours[c][h]} for h in active_hours]} for c in canteen_hours}
    return {'busiest_hour':busiest if total else None,'least_busy_hour':least if total else None,'average_orders_per_hour':round(total/len(list(active_hours)),2),
            'by_hour':by_hour,'by_canteen':by_canteen,'by_weekday':[{'weekday':name,'orders':n} for (_,name),n in sorted(weekdays.items())],
            'data_sources':{'REAL':sources['REAL'],'SYNTHETIC':sources['SYNTHETIC']}}

def stock_wastage_analysis():
    groups=defaultdict(list)
    for row in read_training_data():groups[(row['menu_item'],row['canteen_type'])].append(row)
    result=[]
    for (name,canteen),rows in groups.items():
        stock=[r['initial_stock'] for r in rows];remaining=[r['remaining_stock'] for r in rows];rates=[r['remaining_stock']/r['initial_stock'] for r in rows if r['initial_stock']>0];sold_out=sum(r['sold_out'] for r in rows)
        result.append({'menu_item':name,'canteen_type':canteen,'days_recorded':len(rows),'stockout_rate':round(sold_out/len(rows),3),'average_remaining_quantity':round(mean(remaining),1),
                       'average_remaining_percentage':round(100*mean(rates),1) if rates else 0,'sold_out_days':sold_out,'source_counts':dict(Counter(r['data_source'] for r in rows))})
    result.sort(key=lambda r:(r['stockout_rate'],r['average_remaining_percentage']),reverse=True)
    try:live=get_live_stock()
    except Exception:live=[]
    return {'historical_items':result,'live_stock':live,'has_actual_wastage_records':False,'note':'Remaining stock is a potential-wastage indicator, not confirmed food waste. Source counts separate synthetic and real history.'}

def combined_insights(target_date):
    forecast=forecast_for_date(target_date);packing=packing_analytics();peak=peak_hour_analytics();stock=stock_wastage_analysis()
    from recommendations import generate_recommendations
    production,recommendations=generate_recommendations(forecast,stock,packing,peak)
    return {'forecast':forecast,'production_recommendations':production,'stockout_wastage':stock,'packing':packing,'peak_hours':peak,'recommendations':recommendations,'model_information':model_information()}

def model_information():
    state=read_sync_state();model=load_model() or {}
    try:
        with SYNTHETIC_ORDERS.open(newline='',encoding='utf-8') as file:synthetic_count=sum(1 for _ in csv.DictReader(file))
    except (OSError,csv.Error):synthetic_count=0
    return {'model':'Pure-Python Random Forest Regressor','synthetic_orders':synthetic_count,'real_orders':len(read_real_orders()),'training_orders':synthetic_count+len(read_real_orders()),
            'last_data_sync_at':state.get('last_sync_at'),'last_sync_status':'Connected' if state.get('database_connected') else 'Not synchronized yet',
            'model_status':'Ready' if model else 'Unavailable','last_training_at':model.get('trained_at'),'training_rows':model.get('training_rows',0),
            'preliminary_estimates':True,'message':'Forecasts use local synthetic history and become more representative as real operational inventory accumulates.'}
