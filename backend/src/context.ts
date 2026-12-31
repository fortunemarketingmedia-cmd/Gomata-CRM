import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-request context, available to services (audit logging) without threading `req` everywhere. */
export type RequestContext = {
  requestId: string;
  ip: string;
  userAgent: string;
  userId?: number;
  partnerId?: number;
  actorType: 'USER' | 'PARTNER' | 'SYSTEM' | 'PUBLIC';
};

export const requestContext = new AsyncLocalStorage<RequestContext>();
export const currentContext = () => requestContext.getStore();
