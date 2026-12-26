const request = require('supertest');
const app = require('../src/api');
const { document } = require('../src/docs/swagger');

const requiredPaths = [
  '/health',
  '/api/orders',
  '/api/orders/{id}/status',
  '/api/riders/{id}/location',
  '/api/riders/{id}/offers/{offerId}/accept',
  '/api/orders/{id}',
  '/api/orders/{id}/track',
  '/api/eval/actors',
  '/api/eval/restaurants/{id}/menu',
  '/api/riders/{id}/offers',
  '/api/payments/webhook',
  '/api/support/ask',
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/me',
];

test('OpenAPI document lists all requested endpoint contracts', () => {
  for (const route of requiredPaths) {
    expect(document.paths).toHaveProperty(route);
  }
  expect(document.paths['/health'].get).toBeDefined();
  expect(document.paths['/api/orders'].post).toBeDefined();
  expect(document.paths['/api/orders/{id}/status'].post).toBeDefined();
  expect(document.paths['/api/riders/{id}/location'].post).toBeDefined();
  expect(document.paths['/api/riders/{id}/offers/{offerId}/accept'].post).toBeDefined();
  expect(document.paths['/api/orders/{id}'].get).toBeDefined();
  expect(document.paths['/api/orders/{id}/track'].get).toBeDefined();
  expect(document.paths['/api/eval/actors'].post).toBeDefined();
  expect(document.paths['/api/eval/restaurants/{id}/menu'].get).toBeDefined();
  expect(document.paths['/api/riders/{id}/offers'].get).toBeDefined();
  expect(document.paths['/api/payments/webhook'].post).toBeDefined();
  expect(document.paths['/api/support/ask'].post).toBeDefined();
});

test('OpenAPI order schema requires the response ID, status, and total', () => {
  expect(document.components.schemas.Order.required).toEqual(
    expect.arrayContaining(['id', 'status', 'total']),
  );
  expect(document.components.schemas.Order.properties.id).toEqual({
    type: 'string',
  });
});

test('GET /docs serves the local Swagger UI', async () => {
  const response = await request(app).get('/docs').redirects(1);
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toMatch(/text\/html/);
  expect(response.text).toContain('Swagger UI');

  const initialization = await request(app).get('/docs/swagger-ui-init.js');
  expect(initialization.status).toBe(200);
  expect(initialization.headers['content-type']).toMatch(/javascript/);
  expect(initialization.text).toContain('/api/payments/webhook');
});

test('GET /health returns the API liveness response without authentication', async () => {
  const response = await request(app).get('/health');
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ status: 'ok' });
});
