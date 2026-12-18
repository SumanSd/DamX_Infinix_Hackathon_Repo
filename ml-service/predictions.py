import csv
import json
from datetime import date
from statistics import mean,median
from config import MODEL_PATH,SAFETY_BUFFER,SYNTHETIC_ORDERS
from data_sync import get_current_menu,read_real_orders
from train_model import features_from_history,load_model,predict_model,read_training_data

def forecast_for_date(target_date:date):
    history=read_training_data();menu=get_current_menu();model=load_model();real_orders=read_real_orders()
    synth_orders=[]
    try:
        with SYNTHETIC_ORDERS.open(newline='',encoding='utf-8') as file:synth_orders=list(csv.DictReader(file))
    except (OSError,csv.Error):pass
    order_counts={};item_counts=[]
    for order in real_orders:
        day=order.get('date')
        if day:order_counts[day]=order_counts.get(day,0)+1
        item_counts.append(sum(int(line.get('quantity',0)) for line in order.get('items',[])))
    synth_counts={};synth_item_counts=[]
    for row in synth_orders:
        if row.get('date'):synth_counts[row['date']]=synth_counts.get(row['date'],0)+1
        try:synth_item_counts.append(sum(int(x['quantity']) for x in json.loads(row.get('items') or '[]')))
        except (ValueError,TypeError,KeyError):pass
    real_share=min(.85,len(real_orders)/(len(real_orders)+500)) if real_orders else 0
    real_avg=mean(order_counts.values()) if order_counts else 0;synth_avg=mean(synth_counts.values()) if synth_counts else 0
    predicted_orders=real_share*real_avg+(1-real_share)*synth_avg
    avg_items=mean(item_counts) if item_counts else (mean(synth_item_counts) if synth_item_counts else 1.7)
    output=[]
    for item in menu:
        name=item['name'];canteen=item['canteen_type'];matching=[r for r in history if r['menu_item']==name and r['canteen_type']==canteen and r['date']<target_date]
        features=features_from_history(history,name,canteen,target_date)
        if model and len(matching)>=3 and name in model.get('categories',{}).get('items',{}):raw=max(0,predict_model(model,features));source='MODEL'
        else:
            canteen_rows=[r for r in history if r['canteen_type']==canteen and r['date']<target_date]
            raw=features['historical_average_28'] if matching else (mean(r['target'] for r in canteen_rows) if canteen_rows else 0);source='HISTORICAL AVERAGE FALLBACK'
        quantity=max(0,int(round(raw)));price=float(item.get('price') or 0)
        output.append({'menu_item':name,'canteen_type':canteen,'category':item.get('category',''),'price':price,'predicted_quantity':quantity,
                       'historical_average_daily_sales':round(features['historical_average_28'],2),'typical_daily_stock':int(round(median([r['initial_stock'] for r in matching]))) if matching else 0,
                       'stockout_rate':round(features['stockout_rate_28'],3),'recent_trend':round(features['recent_trend'],2),'history_days':len(matching),
                       'has_real_history':any(r['data_source']=='REAL' for r in matching),'estimate_source':source,'predicted_revenue':round(quantity*price,2)})
    revenue=sum(r['predicted_revenue'] for r in output)
    return {'date':target_date.isoformat(),'predicted_total_items':sum(r['predicted_quantity'] for r in output),'predicted_total_orders':int(round(predicted_orders)),
            'predicted_revenue':round(revenue,2),'food_predicted_revenue':round(sum(r['predicted_revenue'] for r in output if r['canteen_type']=='food'),2),
            'snacks_predicted_revenue':round(sum(r['predicted_revenue'] for r in output if r['canteen_type']=='snacks'),2),'average_items_per_order':round(avg_items,2),
            'items':output,'prediction_type':'PRELIMINARY ESTIMATE','data_source_summary':{'synthetic_orders':500,'real_orders':len(real_orders),'synthetic_data_included':True},'safety_buffer':SAFETY_BUFFER}
