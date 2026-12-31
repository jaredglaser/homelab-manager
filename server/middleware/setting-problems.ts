import { defineMiddleware, toResponse } from 'h3';
import { serverFetch } from 'nitro/app';
import { answerWhileSettingsAreWrong } from '../../src/lib/config/setting-problems';

export default defineMiddleware(
  async (event, next) =>
    (await answerWhileSettingsAreWrong(event.req, {
      renderHere: async () => await toResponse(await next(), event),
      fetchFromApp: serverFetch,
    })) ?? next(),
);
