const list = [['post','/api/auth/register','{role,email,password,lat,lng}'],['post','/api/auth/login','{email,password}'],
['post','/api/eval/actors','{riders,restaurants,customers,near,rider_capacity}'],['post','/api/orders','{restaurant_id,total,items,dropoff}'],
['post','/api/orders/{id}/status','{status}'],['get','/api/orders/{id}'],['get','/api/orders/{id}/track'],
['post','/api/riders/{id}/location','{lat,lng}'],['get','/api/riders/{id}/offers'],['post','/api/riders/{id}/offers/{offerId}/accept'],
['post','/api/payments/webhook','{id,type,data:{order_id,amount}}'],['post','/api/support/ask','{order_id,question}'],['get','/api/ops/delays'],['get','/api/ops/stats']];
const paths = {};
for (const [method, path, body] of list) (paths[path] ||= {})[method] = {
  summary: body ? `Body: ${body}` : path, security: [{ bearer: [] }],
  parameters: [...path.matchAll(/{(\w+)}/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } })),
  ...(path === '/api/orders' && { description: 'Requires Idempotency-Key header' }),
  ...(body && { requestBody: { content: { 'application/json': { schema: { type: 'object' } } } } }),
  responses: { 200: { description: 'OK' }, 400: { description: '{error:{code,message}}' } } };
export default { openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0.0' }, paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } };
