def answer_question(question, insights):
    text = (question or '').strip().lower()
    if not text:
        return {'answer':'Ask about tomorrow’s demand, production quantities, stock risks, busy hours, or packing delays.','assistant_type':'Data-driven assistant'}
    forecast = insights.get('forecast', {})
    items = forecast.get('items', [])
    production = insights.get('production_recommendations', [])
    stock = insights.get('stockout_wastage', {})
    packing = insights.get('packing', {})
    peak = insights.get('peak_hours', {})
    if any(k in text for k in ('stockout','sold out','run out')):
        rows = sorted(stock.get('historical_items', []), key=lambda x:x.get('stockout_rate',0), reverse=True)[:3]
        answer = 'Highest historical stockout risk: ' + (', '.join(f"{r['menu_item']} ({r['stockout_rate']:.0%})" for r in rows if r.get('stockout_rate',0)>0) or 'No stockouts are recorded in the available data.')
    elif any(k in text for k in ('waste','overprodu','left over','remaining stock')):
        rows = sorted(stock.get('historical_items', []), key=lambda x:x.get('average_remaining_percentage',0), reverse=True)[:3]
        answer = 'Highest average remaining-stock indicators: ' + (', '.join(f"{r['menu_item']} ({r['average_remaining_percentage']:.0f}%)" for r in rows) or 'No inventory history is available.') + '. Remaining stock is only a potential-wastage indicator; confirmed waste is not tracked.'
    elif any(k in text for k in ('busy','peak','hour')):
        answer = f"The busiest recorded hour is {peak['busiest_hour']:02d}:00." if peak.get('busiest_hour') is not None else 'There is not enough order history to identify a peak hour.'
    elif any(k in text for k in ('delay','packing','wait','queue','bottleneck')):
        answer = f"There are {len(packing.get('active_delayed_orders', []))} currently delayed orders. Average recorded packing time is {packing.get('average_packing_minutes') or 'not available'} minutes."
    elif any(k in text for k in ('revenue','sales','earn')):
        answer = f"Forecast gross revenue for {forecast.get('date','the selected date')} is ₹{forecast.get('predicted_revenue',0):,.0f}, based on predicted item demand and current menu prices."
    else:
        matched = next((row for row in production if row['menu_item'].lower() in text), None)
        if matched:
            answer = f"For {matched['menu_item']}, forecast demand is {matched['predicted_quantity']:.0f}; the suggested production quantity is {matched['recommended_production']} including the configured safety buffer."
        elif any(k in text for k in ('recommend','produce','make','quantity','tomorrow','forecast','demand','menu')):
            top = sorted(production, key=lambda x:x.get('predicted_quantity',0), reverse=True)[:5]
            answer = 'Highest forecast quantities: ' + (', '.join(f"{r['menu_item']} {r['recommended_production']} (suggested)" for r in top) or 'No forecast is available.')
        else:
            answer = 'I can answer from the available order and inventory data. Try asking about forecast quantities, stockouts, remaining stock, peak hours, revenue, or packing delays.'
        return {'answer':answer,'assistant_type':'Data-driven assistant','data_date':forecast.get('date')}
