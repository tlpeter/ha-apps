FROM node:22-alpine

WORKDIR /app
COPY app/ /app/

ENV NODE_ENV=production
ENV PORT=8098
ENV APP_VERSION=0.2.1

CMD ["node", "server.js"]
