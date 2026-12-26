# AI order support

## Customer endpoint

`POST /api/support/ask` requires a customer JWT:

```http
Authorization: Bearer <JWT>
Content-Type: application/json
```

```json
{
  "order_id": "507f1f77bcf86cd799439011",
  "question": "Where is my order?"
}
```

`orderId` is also accepted as a request field. The request is otherwise strict:
customer identity always comes from the JWT, never from the body or question.

Configure `AI_API_KEY` and `AI_MODEL` in the API process environment. The
official OpenAI Node SDK is used; credentials are not stored in source code or
logged. The customer question and the minimum verified result from any tools
the model requests are sent to the configured OpenAI model to generate its
answer. Do not put secrets or unrelated personal information in the question.

## Tool-calling flow (simple Hinglish)

1. Customer JWT se customer identity milti hai; request ke `order_id` ki
   ownership MongoDB mein check hoti hai.
2. OpenAI ko question aur fixed backend tools ki definitions milti hain.
3. Model tool call maange to server tool name/arguments validate karta hai;
   sirf allowlisted functions chal sakte hain, Mongo query model nahi chalata.
4. Har customer tool order ownership verify karke real MongoDB status,
   location, ETA ya delay evidence read karta hai.
5. Verified tool result model ko wapas diya jata hai. Model final answer banata
   hai; provider ya required tool fail ho to API success-shaped answer nahi
   deti.

The assistant is instructed to say when a value is unavailable and is required
to use a backend tool before answering with order facts. Rider location is
available only while its last ping is fresh. ETA uses straight-line Haversine
distance, not road routing.

## Admin inspection

`GET /api/support/orders/:id/delay-classification` requires an admin JWT. It
returns the classification and supporting database evidence. Classification
uses actual order-event timestamps, payment records, dispatch offers/state,
and rider-location freshness. Thresholds can be configured with
`SUPPORT_PAYMENT_DELAY_MINUTES`, `SUPPORT_PREPARATION_DELAY_MINUTES`,
`SUPPORT_RIDER_DELAY_MINUTES`, and `SUPPORT_LOCATION_STALE_SECONDS`.
