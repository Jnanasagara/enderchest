FROM node:22-bookworm-slim

WORKDIR /app

COPY updater/gateway.mjs updater/gateway-state.mjs updater/status-capability.mjs updater/public-status.mjs updater/state.mjs updater/releases.mjs updater/browser-status.mjs ./updater/
RUN mkdir -p /var/lib/enderchest/gateway && chown node:node /var/lib/enderchest/gateway

ENV NODE_ENV=production
USER node

EXPOSE 3000
CMD ["node", "updater/gateway.mjs"]
