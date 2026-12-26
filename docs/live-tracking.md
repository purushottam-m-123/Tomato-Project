# Live order tracking

`GET /api/orders/:id/track` opens an order-scoped Server-Sent Events stream. The
caller must be the customer who owns the order and must authenticate with a
JWT in the `Authorization` header. The endpoint sends `order.snapshot` first,
then `order.updated`, `rider.location`, and `order.eta` events as they occur.
SSE heartbeats are comments (`: heartbeat`) and can be ignored by clients.

Native `EventSource` does not support setting an arbitrary Authorization
header. Use `fetch` and read its response stream instead:

```js
const response = await fetch(`/api/orders/${orderId}/track`, {
  headers: { Authorization: `Bearer ${token}` },
});

if (!response.ok || !response.body) {
  throw new Error(`Tracking request failed: ${response.status}`);
}

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = '';

while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let boundary = buffer.indexOf('\n\n');
  while (boundary !== -1) {
    const block = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const event = block.match(/^event: (.+)$/m)?.[1];
    const data = block.match(/^data: (.+)$/m)?.[1];
    if (event && data) {
      handleTrackingEvent(event, JSON.parse(data));
    }
    boundary = buffer.indexOf('\n\n');
  }
}
```

New orders can include an optional `deliveryLocation` as `{ "lat": 22.72,
"lng": 75.86 }`; it is stored as a GeoJSON Point with `[longitude, latitude]`.
ETA is calculated from the latest rider location to that destination using
Haversine straight-line distance, configurable `ETA_AVERAGE_SPEED_KMH` (default
25) and `ETA_DELAY_BUFFER_MINUTES` (default 2). It is an estimate, not road
distance or a route-aware prediction. If no fresh rider location or destination
is available, the stream omits the corresponding location or ETA event.
