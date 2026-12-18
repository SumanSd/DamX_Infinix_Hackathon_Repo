import math


def generate_recommendations(forecast, stock, packing, peak):
    history = {}
    for row in stock.get('historical_items', []):
        history[(row['menu_item'],row['canteen_type'])] = row
    production = []
    recommendations = []
    for item in forecast.get('items', []):
        name = item['menu_item']
        stats = history.get((name,item.get('canteen_type')), {})
        predicted = max(0, float(item.get('predicted_quantity', 0)))
        historical = float(item.get('historical_average_daily_sales', 0) or 0)
        recommended = int(math.ceil(predicted * (1 + forecast.get('safety_buffer', .1))))
        remaining_pct = stats.get('average_remaining_percentage', 0)
        stockout_rate = stats.get('stockout_rate', 0)
        if stockout_rate >= .15 and predicted > 0:
            reason = f"{stockout_rate:.0%} of recorded days sold out; keep a {forecast.get('safety_buffer', .1):.0%} buffer."
            recommendations.append({'priority':'HIGH' if stockout_rate >= .3 else 'MEDIUM','category':'Stockout prevention','item':name,'canteen_type':item.get('canteen_type'),'evidence':reason})
        elif remaining_pct >= 35 and predicted < historical:
            reason = f"Average remaining stock was {remaining_pct:.0f}% and forecast demand is below the historical average."
            recommended = int(math.ceil(predicted))
            recommendations.append({'priority':'MEDIUM','category':'Overproduction risk','item':name,'canteen_type':item.get('canteen_type'),'evidence':reason})
        else:
            reason = 'Forecast demand plus the configured safety buffer.'
        delta = ((recommended - historical) / historical * 100) if historical else None
        production.append({'menu_item':name,'canteen_type':item.get('canteen_type'),'predicted_quantity':round(predicted,1),
                           'historical_average_quantity':round(historical,1),'average_remaining_percentage':round(remaining_pct,1),
                           'stockout_rate':round(stockout_rate,3),'recommended_production':recommended,'change_percent':round(delta,1) if delta is not None else None,'reason':reason})
    delayed = packing.get('active_delayed_orders', [])
    if delayed:
        recommendations.append({'priority':'HIGH','category':'Queue bottleneck','item':None,'canteen_type':None,
                                'evidence':f"{len(delayed)} active order(s) exceed the packing delay threshold. Review the oldest delayed orders and staff coverage."})
    busiest = peak.get('busiest_hour')
    if busiest is not None:
        peak_count = next((r['orders'] for r in peak.get('by_hour',[]) if r['hour']==busiest),0)
        average = peak.get('average_orders_per_hour',0)
        if average and peak_count > average * 1.5:
            recommendations.append({'priority':'MEDIUM','category':'Peak-hour staffing','item':None,'canteen_type':None,
                                    'evidence':f"{busiest:02d}:00 is the busiest recorded hour ({peak_count} orders versus {average:.1f} average per hour). Schedule coverage before this period."})
    return production, recommendations
