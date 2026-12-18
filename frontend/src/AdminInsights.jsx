import { useCallback, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, money } from './services/api.js';
import './insights.css';

const tomorrow = () => { const date = new Date(); date.setDate(date.getDate()+1); return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(date); };
const hourLabel = hour => `${String(hour).padStart(2,'0')}:00`;

export default function AdminInsights({ session }) {
  const [selectedDate, setSelectedDate] = useState(tomorrow);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState([]);
  const [asking, setAsking] = useState(false);
  const [retraining, setRetraining] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await api.get('/admin/insights/combined', { params:{date:selectedDate} });
      setData(response.data); setError('');
    } catch (e) { setError(e.response?.data?.message || 'Could not load demand insights.'); }
    finally { setBusy(false); }
  }, [selectedDate]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 10000);
    const socket = io(import.meta.env.VITE_SOCKET_URL || 'http://localhost:4000', { auth:{token:session.token} });
    ['orders:updated','orders:new','inventory:updated','menu:updated'].forEach(event=>socket.on(event,refresh));
    return () => { window.clearInterval(timer); socket.disconnect(); };
  }, [refresh, session.token]);

  const ask = async event => {
    event.preventDefault(); if (!question.trim()) return;
    const prompt = question.trim(); setQuestion(''); setMessages(current=>[...current,{role:'user',text:prompt}]); setAsking(true);
    try { const response=await api.post('/admin/insights/assistant',{question:prompt,date:selectedDate}); setMessages(current=>[...current,{role:'assistant',text:response.data.answer}]); }
    catch(e) { setMessages(current=>[...current,{role:'assistant',text:e.response?.data?.message || 'The insights assistant is unavailable.'}]); }
    finally { setAsking(false); }
  };

  const retrain = async () => { setRetraining(true); try { await api.post('/admin/insights/retrain'); await refresh(); } catch(e) { setError(e.response?.data?.message || 'Could not request model training.'); } finally { setRetraining(false); } };
  const forecast = data?.forecast || {};
  const stock = data?.stockout_wastage || {};
  const packing = data?.packing || {};
  const peak = data?.peak_hours || {};
  const model = data?.model_information || {};

  if (busy && !data) return <div className="insights-loading">Loading AI and demand insights…</div>;
  return <section className="insights-page">
    <header className="insights-heading"><div><div className="eyebrow">DEMAND PLANNING · LIVE ANALYTICS</div><h2>AI-powered insights.</h2><p>Forecasts combine historical demand, current prices and live operational data.</p></div><label>Forecast date<input type="date" min={tomorrow()} value={selectedDate} onChange={e=>setSelectedDate(e.target.value)}/></label></header>
    {error && <div className="insights-alert">{error}</div>}
    <div className="insights-kpis">
      <article><span>EXPECTED ITEMS</span><b>{forecast.predicted_total_items ?? '—'}</b><small>Across active menu items</small></article>
      <article><span>ESTIMATED ORDERS</span><b>{forecast.predicted_total_orders ?? '—'}</b><small>{forecast.average_items_per_order ?? '—'} items per order, estimated</small></article>
      <article><span>FORECAST REVENUE</span><b>{money(forecast.predicted_revenue)}</b><small>At current menu prices</small></article>
      <article><span>SAFETY BUFFER</span><b>{Math.round((forecast.safety_buffer||0)*100)}%</b><small>Added to recommended production</small></article>
    </div>
    <div className="insights-grid">
      <article className="insights-card insights-chart-card"><div className="insights-card-title"><div><h3>Demand forecast by item</h3><p>{forecast.date || selectedDate} · preliminary estimate</p></div><span className="insights-badge">Random Forest</span></div><div className="insights-chart"><ResponsiveContainer width="100%" height="100%"><BarChart data={forecast.items||[]} margin={{top:10,right:12,bottom:45,left:-12}}><CartesianGrid strokeDasharray="3 3" vertical={false}/><XAxis dataKey="menu_item" angle={-35} textAnchor="end" interval={0} height={62} tick={{fontSize:11}}/><YAxis allowDecimals={false} tick={{fontSize:11}}/><Tooltip/><Bar dataKey="predicted_quantity" name="Predicted quantity" fill="#65856a" radius={[5,5,0,0]}/></BarChart></ResponsiveContainer></div></article>
      <article className="insights-card"><div className="insights-card-title"><div><h3>Busy hours</h3><p>Historical order arrivals by hour</p></div></div><div className="insights-chart small-chart"><ResponsiveContainer width="100%" height="100%"><BarChart data={(peak.by_hour||[]).map(row=>({...row,label:hourLabel(row.hour)}))} margin={{top:10,right:5,bottom:5,left:-18}}><CartesianGrid strokeDasharray="3 3" vertical={false}/><XAxis dataKey="label" tick={{fontSize:10}}/><YAxis allowDecimals={false} tick={{fontSize:10}}/><Tooltip/><Bar dataKey="orders" name="Orders" fill="#d59b69" radius={[4,4,0,0]}/></BarChart></ResponsiveContainer></div><div className="insights-inline-stats"><span>Busiest <b>{peak.busiest_hour==null?'—':hourLabel(peak.busiest_hour)}</b></span><span>Avg/hour <b>{peak.average_orders_per_hour??'—'}</b></span></div></article>
    </div>
    <article className="insights-card"><div className="insights-card-title"><div><h3>Suggested production</h3><p>Forecast plus safety buffer; adjust against today’s live stock before prep.</p></div></div><div className="insights-table-wrap"><table className="insights-table"><thead><tr><th>ITEM</th><th>CANTEEN</th><th>FORECAST</th><th>HIST. AVG.</th><th>STOCKOUT RATE</th><th>SUGGESTED PREP</th><th>REASON</th></tr></thead><tbody>{(data?.production_recommendations||[]).map(row=><tr key={row.menu_item}><td><b>{row.menu_item}</b></td><td>{row.canteen_type}</td><td>{row.predicted_quantity}</td><td>{row.historical_average_daily_sales ?? row.historical_average_quantity ?? '—'}</td><td>{Math.round((row.stockout_rate||0)*100)}%</td><td><b>{row.recommended_production}</b></td><td>{row.reason}</td></tr>)}</tbody></table></div></article>
    <div className="insights-grid">
      <article className="insights-card"><div className="insights-card-title"><div><h3>Stockout and remaining-stock signals</h3><p>Historical inventory; remaining stock is a potential wastage signal, not confirmed waste.</p></div></div><div className="insights-table-wrap"><table className="insights-table compact"><thead><tr><th>ITEM</th><th>STOCKOUT DAYS</th><th>STOCKOUT RATE</th><th>AVG. REMAINING</th><th>DAYS</th></tr></thead><tbody>{(stock.historical_items||[]).slice(0,8).map(row=><tr key={row.menu_item}><td>{row.menu_item}</td><td>{row.sold_out_days}</td><td>{Math.round(row.stockout_rate*100)}%</td><td>{row.average_remaining_percentage}%</td><td>{row.days_recorded}</td></tr>)}</tbody></table></div><p className="insights-footnote">Confirmed food wastage is not tracked by the current inventory system.</p></article>
      <article className="insights-card"><div className="insights-card-title"><div><h3>Packing and queue</h3><p>Order timestamps and current in-progress orders</p></div></div><div className="insights-metric-list"><div><span>Avg. packing time</span><b>{packing.average_packing_minutes == null?'—':`${packing.average_packing_minutes} min`}</b></div><div><span>Orders with valid timestamps</span><b>{packing.completed_orders_with_valid_timestamps||0}</b></div><div><span>Active delayed orders</span><b>{packing.active_delayed_orders?.length||0}</b></div>{(packing.active_delayed_orders||[]).slice(0,4).map(row=><div key={row.order_id} className="insights-delay"><span>Token {row.token||'—'} · {row.canteen_type}</span><b>{row.minutes_in_packing} min</b></div>)}</div>{packing.item_associations?.length>0&&<div className="insights-associated"><span>Items linked to longer packing times</span><b>{packing.item_associations.slice(0,3).map(row=>`${row.item} (${row.average_packing_minutes}m)`).join(' · ')}</b></div>}</article>
    </div>
    <div className="insights-grid">
      <article className="insights-card"><div className="insights-card-title"><div><h3>Operational recommendations</h3><p>Generated from forecast, stock and queue patterns</p></div></div>{data?.recommendations?.length?<div className="insights-recommendations">{data.recommendations.map((row,index)=><div key={`${row.category}-${row.item||index}`}><span className={`insights-priority ${row.priority?.toLowerCase()}`}>{row.priority}</span><b>{row.category}{row.item?` · ${row.item}`:''}</b><p>{row.evidence}</p></div>)}</div>:<p className="insights-empty">No actionable signals found in the current data.</p>}</article>
      <article className="insights-card insights-model-card"><div className="insights-card-title"><div><h3>Forecast model</h3><p>History is stored locally by the ML service.</p></div><button className="button small-outline" onClick={retrain} disabled={retraining}>{retraining?'Starting…':'Retrain model'}</button></div><div className="insights-model-stats"><div><span>STATUS</span><b>{model.model_status||'Unavailable'}</b></div><div><span>SYNTHETIC ORDERS</span><b>{model.synthetic_orders??500}</b></div><div><span>REAL ORDERS</span><b>{model.real_orders??0}</b></div><div><span>TRAINING ROWS</span><b>{model.training_rows??0}</b></div></div><p className="insights-footnote">{model.message || 'MongoDB order and inventory snapshots are read-only. Forecasts are preliminary estimates.'}</p><p className="insights-footnote">Last MongoDB sync: {model.last_data_sync_at?new Date(model.last_data_sync_at).toLocaleString():'Not synchronized yet'} · source status: {model.last_sync_status||'Unknown'}</p></article>
    </div>
    <article className="insights-card insights-assistant"><div className="insights-card-title"><div><h3>Ask about the data</h3><p>Answers are generated from the current forecast and analytics. No LLM is required.</p></div><span className="insights-badge">Data-driven assistant</span></div><div className="insights-prompts">{['What should we prepare tomorrow?','Which items have the highest stockout risk?','When is the busiest hour?','Are any orders delayed?'].map(value=><button key={value} onClick={()=>setQuestion(value)}>{value}</button>)}</div>{messages.length>0&&<div className="insights-chat">{messages.slice(-6).map((message,index)=><p className={message.role} key={index}><b>{message.role==='user'?'You':'Assistant'}</b>{message.text}</p>)}</div>}<form className="insights-ask-form" onSubmit={ask}><input value={question} onChange={e=>setQuestion(e.target.value)} placeholder="Ask about demand, inventory, revenue or the queue…"/><button className="button primary" disabled={asking||!question.trim()}>{asking?'Thinking…':'Ask'}</button></form></article>
  </section>;
}
