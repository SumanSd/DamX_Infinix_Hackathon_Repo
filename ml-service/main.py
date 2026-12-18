import asyncio
import csv
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel
from config import BUSINESS_TIMEZONE, MODEL_PATH, SYNC_INTERVAL_SECONDS, SYNTHETIC_ORDERS, TZ
from analytics import combined_insights, model_information, packing_analytics, peak_hour_analytics, stock_wastage_analysis
from assistant import answer_question
from data_sync import rebuild_training_dataset, sync_real_data
from generate_dataset import generate_dataset
from predictions import forecast_for_date
from recommendations import generate_recommendations
from train_model import train_and_save

state = {'training_status':'Starting', 'last_error':None, 'last_trained_at':None}
training_lock = asyncio.Lock()
pending_training = False

async def run_training():
    global pending_training
    if training_lock.locked():
        pending_training = True
        return
    async with training_lock:
        while True:
            pending_training = False
            state.update({'training_status':'Training', 'last_error':None})
            try:
                result = await asyncio.to_thread(train_and_save)
                state.update({'training_status':'Ready', 'last_trained_at':result['trained_at'], 'last_error':None})
            except Exception as exc:
                state.update({'training_status':'Unavailable' if not MODEL_PATH.exists() else 'Ready', 'last_error':str(exc)})
            if not pending_training:
                break

async def poll_mongo():
    while True:
        try:
            result = await asyncio.to_thread(sync_real_data)
            if result.get('new_order_ids'):
                asyncio.create_task(run_training())
        except Exception as exc:
            state['last_error'] = f'MongoDB sync unavailable: {exc}'
        await asyncio.sleep(SYNC_INTERVAL_SECONDS)

@asynccontextmanager
async def lifespan(_app):
    if not SYNTHETIC_ORDERS.exists():
        await asyncio.to_thread(generate_dataset)
    try:
        with SYNTHETIC_ORDERS.open(newline='',encoding='utf-8') as file:
            if sum(1 for _ in csv.DictReader(file)) != 500: await asyncio.to_thread(generate_dataset)
    except Exception:
        await asyncio.to_thread(generate_dataset)
    await asyncio.to_thread(rebuild_training_dataset)
    initial_sync = None
    try:
        initial_sync = await asyncio.to_thread(sync_real_data)
        if initial_sync.get('new_order_ids'):
            state['training_status'] = 'Training'
    except Exception as exc:
        state['last_error'] = f'MongoDB sync unavailable: {exc}'
    if not MODEL_PATH.exists():
        await run_training()
    else:
        state['training_status'] = 'Ready'
        if initial_sync and initial_sync.get('new_order_ids'):
            asyncio.create_task(run_training())
    poll_task = asyncio.create_task(poll_mongo())
    yield
    poll_task.cancel()
    try: await poll_task
    except asyncio.CancelledError: pass

app = FastAPI(title='Canteen Demand Insights', version='1.0.0', lifespan=lifespan)

def selected_date(value: str | None):
    tomorrow = datetime.now(TZ).date() + timedelta(days=1)
    if not value: return tomorrow
    try: target = date.fromisoformat(value)
    except ValueError: raise HTTPException(400, 'Date must use YYYY-MM-DD format.')
    if target < tomorrow: raise HTTPException(400, f'Forecast date must be tomorrow or later in {BUSINESS_TIMEZONE}.')
    return target

class AssistantQuestion(BaseModel):
    question: str
    date: str | None = None

@app.get('/health')
async def health():
    info = model_information()
    return {'ok':True,'service':'ml-service','model_status':state['training_status'],'database_connected':info.get('last_sync_status') == 'Connected','last_error':state['last_error']}

@app.get('/model')
async def model():
    info = model_information()
    info.update({'model_status':state['training_status'],'last_error':state['last_error'],'last_trained_at':state['last_trained_at'] or info.get('last_training_at')})
    return info

@app.post('/retrain')
async def retrain():
    if training_lock.locked(): return {'accepted':False,'training_status':state['training_status'],'message':'Training is already in progress.'}
    asyncio.create_task(run_training())
    return {'accepted':True,'training_status':'Training'}

@app.get('/forecast')
async def forecast(date_value: str | None = Query(None, alias='date')):
    return forecast_for_date(selected_date(date_value))

@app.get('/production')
async def production(date_value: str | None = Query(None, alias='date')):
    target = selected_date(date_value)
    forecast_result = forecast_for_date(target)
    stock = stock_wastage_analysis()
    packing = packing_analytics()
    peak = peak_hour_analytics()
    rows, recommendations = generate_recommendations(forecast_result, stock, packing, peak)
    return {'date':target.isoformat(),'safety_buffer':forecast_result.get('safety_buffer',None),'items':rows,'recommendations':recommendations}

@app.get('/stockout-wastage')
async def stockout_wastage(): return stock_wastage_analysis()

@app.get('/packing')
async def packing(): return packing_analytics()

@app.get('/peak-hours')
async def peak_hours(): return peak_hour_analytics()

@app.get('/combined')
async def combined(date_value: str | None = Query(None, alias='date')):
    result = combined_insights(selected_date(date_value))
    result['model_information'].update({'model_status':state['training_status'],'last_error':state['last_error'],'last_trained_at':state['last_trained_at'] or result['model_information'].get('last_training_at')})
    return result

@app.post('/assistant')
async def assistant(body: AssistantQuestion):
    target = selected_date(body.date)
    return answer_question(body.question, combined_insights(target))
