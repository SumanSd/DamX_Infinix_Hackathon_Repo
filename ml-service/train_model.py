"""Small pure-Python random forest for demand regression (no native ML wheels)."""
import csv
import json
import math
import os
import random
from datetime import date
from statistics import mean
from config import MODEL_PATH,REAL_ORDERS,TRAINING_DATASET
from data_sync import read_real_orders,read_sync_state

FEATURE_NAMES=['item_code','canteen_code','weekday','is_weekend','historical_average_28','previous_sales','rolling_average_7','recent_trend','stockout_rate_28']

def read_training_data():
    try:
        with TRAINING_DATASET.open(newline='',encoding='utf-8') as file:rows=list(csv.DictReader(file))
    except (OSError,csv.Error):return []
    chosen={}
    for row in rows:
        try:
            day=date.fromisoformat(row['date']);item=row['menu_item'];canteen=row['canteen_type'];sold=float(row.get('quantity_sold') or 0);unmet=float(row.get('estimated_unmet_demand') or 0)
            initial=float(row.get('initial_stock') or 0);remaining=float(row.get('remaining_stock') or 0);price=float(row.get('unit_price') or 0)
            source=row.get('data_source') or 'SYNTHETIC';rank=2 if source=='REAL' else 1
        except (KeyError,ValueError,TypeError):continue
        key=(day.isoformat(),item,canteen);target=sold+(unmet if source=='SYNTHETIC' else 0)
        record={'date':day,'menu_item':item,'canteen_type':canteen,'target':target,'initial_stock':initial,'remaining_stock':remaining,
                'sold_out':str(row.get('sold_out','')).lower() in ('true','1','yes'),'unit_price':price,'data_source':source,'_rank':rank}
        if key not in chosen or rank>=chosen[key]['_rank']:chosen[key]=record
    return sorted(chosen.values(),key=lambda r:(r['menu_item'],r['canteen_type'],r['date']))

def features_from_history(history,menu_item,canteen_type,target_date):
    prior=[r for r in history if r['menu_item']==menu_item and r['canteen_type']==canteen_type and r['date']<target_date]
    prior.sort(key=lambda r:r['date']);sales=[r['target'] for r in prior];recent=sales[-28:];avg=mean(recent) if recent else 0
    last7=mean(sales[-7:]) if sales else avg;previous7=mean(sales[-14:-7]) if len(sales)>=8 else avg
    outs=[float(r['sold_out']) for r in prior[-28:]]
    return {'menu_item':menu_item,'canteen_type':canteen_type,'weekday':target_date.weekday(),'is_weekend':int(target_date.weekday()>=5),
            'historical_average_28':avg,'previous_sales':sales[-1] if sales else 0,'rolling_average_7':last7,'recent_trend':last7-previous7,
            'stockout_rate_28':mean(outs) if outs else 0}

def _tree(rows,rng,depth,max_depth,min_leaf,feature_count):
    values=[r['target'] for r in rows];leaf={'v':mean(values) if values else 0}
    if depth>=max_depth or len(rows)<min_leaf*2:return leaf
    best=None;best_error=float('inf')
    features=rng.sample(range(feature_count),max(1,int(math.sqrt(feature_count))))
    for feature in features:
        distinct=list({r['x'][feature] for r in rows})
        if len(distinct)<2:continue
        lo=min(distinct);hi=max(distinct)
        for _ in range(min(5,len(distinct)-1)):
            threshold=rng.uniform(lo,hi)
            left=[r for r in rows if r['x'][feature]<=threshold];right=[r for r in rows if r['x'][feature]>threshold]
            if len(left)<min_leaf or len(right)<min_leaf:continue
            lmean=mean(r['target'] for r in left);rmean=mean(r['target'] for r in right)
            err=sum((r['target']-lmean)**2 for r in left)+sum((r['target']-rmean)**2 for r in right)
            if err<best_error:best_error=err;best=(feature,threshold,left,right)
    if not best:return leaf
    feature,threshold,left,right=best
    return {'f':feature,'t':threshold,'l':_tree(left,rng,depth+1,max_depth,min_leaf,feature_count),'r':_tree(right,rng,depth+1,max_depth,min_leaf,feature_count)}

def _predict_tree(node,x):
    while 'v' not in node:node=node['l'] if x[node['f']]<=node['t'] else node['r']
    return node['v']

def predict_model(model,features):
    cats=model['categories'];x=[cats['items'].get(features['menu_item'],0),cats['canteens'].get(features['canteen_type'],0),features['weekday'],features['is_weekend'],features['historical_average_28'],features['previous_sales'],features['rolling_average_7'],features['recent_trend'],features['stockout_rate_28']]
    return mean(_predict_tree(tree,x) for tree in model['trees'])

def train_and_save():
    history=read_training_data()
    if not history:raise RuntimeError('Training dataset is empty.')
    item_codes={name:i for i,name in enumerate(sorted({r['menu_item'] for r in history}))};canteen_codes={name:i for i,name in enumerate(sorted({r['canteen_type'] for r in history}))}
    samples=[]
    for row in history:
        f=features_from_history(history,row['menu_item'],row['canteen_type'],row['date'])
        x=[item_codes[f['menu_item']],canteen_codes[f['canteen_type']],f['weekday'],f['is_weekend'],f['historical_average_28'],f['previous_sales'],f['rolling_average_7'],f['recent_trend'],f['stockout_rate_28']]
        samples.append({'x':x,'target':max(0,row['target'])})
    rng=random.Random(46127);trees=[];size=len(samples)
    for _ in range(40):trees.append(_tree([samples[rng.randrange(size)] for _ in range(size)],rng,0,6,3,len(FEATURE_NAMES)))
    real_count=len(read_real_orders());model={'trees':trees,'categories':{'items':item_codes,'canteens':canteen_codes},'trained_at':date.today().isoformat(),
           'model_name':'Pure-Python Random Forest Regressor','training_rows':size,'synthetic_orders':500,'real_orders':real_count,'feature_names':FEATURE_NAMES}
    temp=MODEL_PATH.with_suffix('.json.tmp');temp.write_text(json.dumps(model,separators=(',',':')),encoding='utf-8');os.replace(temp,MODEL_PATH)
    return {'trained_at':model['trained_at'],'training_rows':size,'synthetic_orders':500,'real_orders':real_count}

def load_model():
    try:return json.loads(MODEL_PATH.read_text(encoding='utf-8')) if MODEL_PATH.exists() else None
    except (OSError,json.JSONDecodeError):return None
