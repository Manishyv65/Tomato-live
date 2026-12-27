import { db } from './core.js';
import { tracking } from './dispatch.js';

export async function orderFacts(id) {
  const t = await tracking(id);
  const { rows: [o] } = await db.query('SELECT paid, rider_id, created_at FROM orders WHERE id=$1', [id]);
  const { rows: events } = await db.query('SELECT status, at FROM order_events WHERE order_id=$1 ORDER BY id', [id]);
  const at = s => events.find(e => e.status === s)?.at;
  const mins = (from, to) => from ? ((to || new Date()) - from) / 60000 : 0;
  let delay_reason = 'NONE';
  if (!['DELIVERED', 'CANCELLED'].includes(t.status)) {
    if (!o.paid) delay_reason = 'PAYMENT_PENDING';
    else if (mins(at('ACCEPTED'), at('READY')) > 20) delay_reason = 'SLOW_PREPARATION';
    else if (t.status === 'READY' && !o.rider_id && mins(at('READY')) > 2) delay_reason = 'NO_RIDER_AVAILABLE';
    else if (mins(at('PICKED_UP')) > 30) delay_reason = 'SLOW_DELIVERY';
    else if (o.rider_id && !t.rider_location) delay_reason = 'RIDER_OFFLINE';
  }
  return { ...t, paid: o.paid, delay_reason, timeline: events };
}

const tools = [{ type: 'function', function: { name: 'get_order_status',
  description: 'Real status, ETA, timeline and delay reason of the current order',
  parameters: { type: 'object', properties: {} } } }];

const template = f => `Order status is ${f.status}.` +
  (f.eta_minutes ? ` ETA about ${f.eta_minutes} minutes.` : '') +
  (f.delay_reason !== 'NONE' ? ` Delay reason: ${f.delay_reason.replaceAll('_', ' ').toLowerCase()}.` : ' No delay detected.');

export async function answer(orderId, question) {
  const facts = await orderFacts(orderId);
  let text = template(facts);
  if (process.env.GROQ_API_KEY) try {
    const messages = [{ role: 'system', content: 'You are food delivery support. Always call get_order_status first. Use only tool data. Never invent status, time or reason.' },
      { role: 'user', content: question }];
    const call = async tool_choice => {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b', messages, tools, tool_choice }) });
      if (!r.ok) throw new Error(`LLM ${r.status}`);
      return (await r.json()).choices[0].message;
    };
    const first = await call('required');
    messages.push({ role: 'assistant', tool_calls: first.tool_calls },
      ...first.tool_calls.map(t => ({ role: 'tool', tool_call_id: t.id, content: JSON.stringify(facts) })));
    text = (await call('none')).content || text;
  } catch (e) { console.error(e.message); }
  return { answer: text, order_id: orderId, status: facts.status, eta_minutes: facts.eta_minutes,
    delay_reason: facts.delay_reason, tools_used: ['get_order_status'] };
}
