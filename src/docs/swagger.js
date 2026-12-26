const swaggerUi = require('swagger-ui-express');

const document = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Restaurant ordering, signed payments, rider dispatch, live tracking, and AI-assisted customer support.',
  },
  servers: [{ url: '/', description: 'Current API origin' }],
  tags: [
    { name: 'Health' },
    { name: 'Authentication' },
    { name: 'Orders' },
    { name: 'Riders' },
    { name: 'Dispatch' },
    { name: 'Payments' },
    { name: 'Tracking' },
    { name: 'Support' },
    { name: 'Evaluation' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Send the token as `Authorization: Bearer <JWT>`.',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
      Coordinates: {
        type: 'object',
        required: ['lat', 'lng'],
        additionalProperties: false,
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90, example: 22.7196 },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 75.8577 },
        },
      },
      OrderItemInput: {
        type: 'object',
        required: ['menuItemId', 'quantity'],
        additionalProperties: false,
        properties: {
          menuItemId: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' },
          quantity: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
      Order: {
        type: 'object',
        description: 'Order document returned in order API responses.',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string' },
          _id: { type: 'string' },
          customerId: { type: 'string' },
          restaurantId: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          paymentStatus: {
            type: 'string',
            enum: ['PENDING', 'PROCESSING', 'PAID', 'FAILED', 'REFUNDED'],
          },
          dispatchState: {
            type: 'string',
            enum: [
              'NOT_READY',
              'READY',
              'OFFER_PENDING',
              'ASSIGNED',
              'RETRY_WAIT',
              'NO_RIDER_AVAILABLE',
              'CLOSED',
            ],
          },
          assignedRiderId: { type: 'string', nullable: true },
          total: { type: 'number' },
        },
      },
      RestaurantMenuItem: {
        type: 'object',
        required: ['id', 'name', 'price', 'isAvailable'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          price: { type: 'number', minimum: 0 },
          isAvailable: { type: 'boolean' },
        },
      },
      RestaurantMenuEnvelope: {
        type: 'object',
        required: ['data'],
        properties: {
          data: {
            type: 'object',
            required: ['restaurant'],
            properties: {
              restaurant: {
                type: 'object',
                required: ['id', 'name', 'menuItems'],
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  menuItems: {
                    type: 'array',
                    items: { $ref: '#/components/schemas/RestaurantMenuItem' },
                  },
                },
              },
            },
          },
        },
      },
      OrderEnvelope: {
        type: 'object',
        properties: {
          data: {
            type: 'object',
            properties: { order: { $ref: '#/components/schemas/Order' } },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Check API process liveness',
        responses: {
          200: {
            description: 'API process is responding.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: { status: { type: 'string', enum: ['ok'] } },
                },
                example: { status: 'ok' },
              },
            },
          },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Authentication'],
        summary: 'Register a customer account',
        description: 'Public registration always creates a customer role; callers cannot select a privileged role.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                additionalProperties: false,
                properties: {
                  name: { type: 'string', minLength: 1, maxLength: 120 },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8, maxLength: 72 },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Customer registered and signed in.',
            content: {
              'application/json': {
                example: {
                  token: '<JWT>',
                  user: { id: '<user-id>', name: 'Example Customer', email: 'customer@example.test', role: 'customer' },
                },
              },
            },
          },
          400: { description: 'Invalid input.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          409: { description: 'Email is already registered.' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Authentication'],
        summary: 'Log in with email and password',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                additionalProperties: false,
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8, maxLength: 72 },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated user and JWT.' },
          400: { description: 'Invalid input.' },
          401: { description: 'Email or password is incorrect.' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Authentication'],
        summary: 'Get the authenticated user profile',
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: 'Public user profile.' },
          401: { description: 'Missing, invalid, or expired token.' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order',
        description: 'Customer only. Price is calculated from the restaurant menu. A successful request starts with payment pending.',
        security: [{ bearerAuth: [] }],
        parameters: [{
          in: 'header',
          name: 'Idempotency-Key',
          required: true,
          schema: { type: 'string', minLength: 1, maxLength: 200 },
          description: 'Unique per customer and request payload.',
        }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId', 'items'],
                additionalProperties: false,
                properties: {
                  restaurantId: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' },
                  items: { type: 'array', minItems: 1, maxItems: 100, items: { $ref: '#/components/schemas/OrderItemInput' } },
                  deliveryLocation: { $ref: '#/components/schemas/Coordinates' },
                },
              },
              example: {
                restaurantId: '507f1f77bcf86cd799439011',
                items: [{ menuItemId: '507f1f77bcf86cd799439012', quantity: 2 }],
                deliveryLocation: { lat: 22.7196, lng: 75.8577 },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Order created.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderEnvelope' },
              },
            },
          },
          200: { description: 'Idempotent replay of the matching request.' },
          400: { description: 'Invalid order input or missing idempotency key.' },
          409: { description: 'Idempotency key reused with a different payload.' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get an order visible to the authenticated actor',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        responses: {
          200: {
            description: 'Order snapshot.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderEnvelope' },
              },
            },
          },
          403: { description: 'Order belongs to another customer or actor.' },
          404: { description: 'Order not found.' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Change an order status',
        description: 'Restaurant actors can accept and mark orders ready. Acceptance is rejected until payment is PAID. READY creates a transactional outbox event.',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                additionalProperties: false,
                properties: {
                  status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                },
              },
              example: { status: 'READY' },
            },
          },
        },
        responses: {
          200: {
            description: 'Status changed.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderEnvelope' },
              },
            },
          },
          403: { description: 'Actor is not permitted to change this order.' },
          409: { description: 'Invalid transition, pending payment, or concurrent state conflict.' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update the authenticated rider location',
        description: 'Rider role only; the JWT user must own the rider profile. Coordinates are stored as GeoJSON [longitude, latitude].',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Coordinates' } } },
        },
        responses: {
          200: { description: 'Location and last-seen timestamp updated.' },
          400: { description: 'Invalid coordinates.' },
          403: { description: 'Rider ID is not owned by the authenticated user.' },
        },
      },
      get: {
        tags: ['Riders'],
        summary: 'Get the authenticated rider location',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        responses: { 200: { description: 'Stored rider location and freshness.' }, 403: { description: 'Not permitted.' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch'],
        summary: 'List active offers for the authenticated rider',
        description: 'Response shape is intentionally limited to offer_id and order_id.',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        responses: {
          200: {
            description: 'Active, unexpired rider offers.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['offers'],
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['offer_id', 'order_id'],
                        additionalProperties: false,
                        properties: {
                          offer_id: { type: 'string' },
                          order_id: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                example: { offers: [{ offer_id: 'offer_101', order_id: 'order_101' }] },
              },
            },
          },
          403: { description: 'Rider profile is not owned by the authenticated user.' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'],
        summary: 'Accept a rider offer',
        description: 'Rider role only. The API independently checks offer ownership, expiry, order state, rider freshness, and reserved capacity within a MongoDB transaction.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
        ],
        responses: {
          200: { description: 'Offer accepted and order assigned.' },
          403: { description: 'Rider does not own the offer/profile.' },
          409: { description: 'Offer expired, already handled, or order is no longer available.' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Stream an owned order with Server-Sent Events',
        description: 'Customer role only. Send the JWT in the Authorization header using a fetch streaming client. Events include order.snapshot, order.updated, rider.location, order.eta, and heartbeat comments.',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        responses: {
          200: {
            description: 'Authenticated event stream.',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
                example: 'event: order.snapshot\\ndata: {"order_id":"...","status":"READY"}\\n\\n',
              },
            },
          },
          404: { description: 'Order not found or not owned by the customer.' },
          503: { description: 'Redis tracking transport unavailable.' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive a signed payment success webhook',
        description: 'Send the original JSON bytes. Signature is HMAC-SHA256(secret, timestamp + "." + rawBody); timestamps outside the five-minute tolerance and replayed event IDs are rejected.',
        parameters: [{
          in: 'header',
          name: 'X-Signature',
          required: true,
          schema: { type: 'string', pattern: '^t=\\d{1,12},v1=[a-fA-F0-9]{64}$' },
          example: 't=1700000000,v1=<64-character-hex-digest>',
        }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                additionalProperties: false,
                properties: {
                  id: { type: 'string', example: 'evt_101' },
                  type: { type: 'string', enum: ['payment.succeeded'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    additionalProperties: false,
                    properties: {
                      order_id: { type: 'string', example: '507f1f77bcf86cd799439011' },
                      amount: { type: 'number', example: 500 },
                    },
                  },
                },
              },
              example: {
                id: 'evt_101',
                type: 'payment.succeeded',
                data: { order_id: '507f1f77bcf86cd799439011', amount: 500 },
              },
            },
          },
        },
        responses: {
          200: { description: 'Payment and order payment status committed.' },
          400: { description: 'Malformed JSON or unsupported event.' },
          401: { description: 'Invalid signature or stale timestamp.' },
          404: { description: 'Order not found.' },
          409: { description: 'Duplicate event or amount/state mismatch.' },
          503: { description: 'Webhook secret is not configured.' },
        },
      },
    },
    '/api/eval/restaurants/{id}/menu': {
      get: {
        tags: ['Evaluation'],
        summary: 'List an active restaurant menu for an evaluation customer',
        description: 'Available only when ENABLE_EVAL_ENDPOINT=true. Requires a customer JWT returned by the evaluation actors endpoint. Menu item IDs can be used to create orders.',
        security: [{ bearerAuth: [] }],
        parameters: [{
          in: 'path',
          name: 'id',
          required: true,
          schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' },
        }],
        responses: {
          200: {
            description: 'Restaurant menu with IDs, prices, and availability.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RestaurantMenuEnvelope' },
              },
            },
          },
          400: { description: 'Invalid restaurant ID.' },
          401: { description: 'Missing, invalid, or expired customer JWT.' },
          403: { description: 'A customer role is required.' },
          404: { description: 'Restaurant not found or inactive.' },
          503: { description: 'Evaluation endpoints are disabled.' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create or reuse evaluation actors',
        description: 'Available when ENABLE_EVAL_ENDPOINT=true, including in production and with MongoDB Atlas. Returns role-specific JWTs; enable only in an environment intentionally configured for evaluation.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
                additionalProperties: false,
                properties: {
                  riders: { type: 'integer', minimum: 0, maximum: 100 },
                  restaurants: { type: 'integer', minimum: 0, maximum: 50 },
                  customers: { type: 'integer', minimum: 0, maximum: 500 },
                  run_id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,47}$', default: 'default' },
                  near: { $ref: '#/components/schemas/Coordinates' },
                  rider_capacity: { type: 'integer', minimum: 1, maximum: 20 },
                },
              },
              example: {
                riders: 100,
                restaurants: 10,
                customers: 200,
                run_id: 'local-run-1',
                near: { lat: 22.7196, lng: 75.8577 },
                rider_capacity: 3,
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Evaluation actors and JWTs.',
            content: {
              'application/json': {
                example: {
                  riders: [{ id: '<rider-id>', token: '<JWT>', capacity: 3 }],
                  restaurants: [{ id: '<restaurant-id>', token: '<JWT>' }],
                  customers: [{ id: '<user-id>', token: '<JWT>' }],
                },
              },
            },
          },
          400: { description: 'Actor counts, run ID, or coordinates are invalid.' },
          503: { description: 'Endpoint disabled.' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask AI support about an owned order',
        description: 'Customer role only. The customer identity comes from the JWT; exactly one order_id/orderId is accepted. Backend tools verify ownership and read actual order data.',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                additionalProperties: false,
                properties: {
                  question: { type: 'string', minLength: 1, maxLength: 2000 },
                  order_id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' },
                  orderId: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' },
                },
              },
              example: { order_id: '507f1f77bcf86cd799439011', question: 'Where is my order?' },
            },
          },
        },
        responses: {
          200: { description: 'Database-grounded answer.' },
          400: { description: 'Invalid input or identity fields supplied.' },
          401: { description: 'Missing, invalid, or expired JWT.' },
          502: { description: 'Model returned an invalid response or unsupported tool call.' },
          503: { description: 'AI provider or order data is unavailable.' },
        },
      },
    },
    '/api/support/orders/{id}/delay-classification': {
      get: {
        tags: ['Support'],
        summary: 'Inspect delay classification (admin only)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } }],
        responses: {
          200: { description: 'Classification and supporting database evidence.' },
          403: { description: 'Admin role required.' },
          404: { description: 'Order not found.' },
        },
      },
    },
  },
};

module.exports = {
  document,
  serve: swaggerUi.serve,
  setup: swaggerUi.setup(document, {
    swaggerOptions: { persistAuthorization: false },
  }),
};
