'use strict';
// Deliberately disconnected: a provider must implement authenticated webhooks,
// durable clientRef idempotency and reconciliation before it can be enabled.
class AggregatorProvider {
  async send() { throw Object.assign(new Error('Aggregator not configured'),{code:'NOT_IMPLEMENTED'}); }
  parseDeliveryWebhook() { throw Object.assign(new Error('Aggregator not configured'),{code:'NOT_IMPLEMENTED'}); }
  parseInboundWebhook() { throw Object.assign(new Error('Aggregator not configured'),{code:'NOT_IMPLEMENTED'}); }
}
module.exports=AggregatorProvider;
