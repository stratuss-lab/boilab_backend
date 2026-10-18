FROM node:26-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install --no-audit --no-fund; fi

FROM deps AS build
COPY . .
RUN npm run build

FROM node:26-alpine AS runtime
WORKDIR /app

RUN apk add --no-cache ca-certificates

COPY vendor/aws-rds/global-bundle.pem /etc/ssl/certs/aws-rds-global-bundle.pem

ENV NODE_ENV=production
ENV DATABASE_SSL_MODE=verify-full
ENV DATABASE_SSL_CA_PATH=/etc/ssl/certs/aws-rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/aws-rds-global-bundle.pem

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev --no-audit --no-fund; fi
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/apps/api/apps/api/src/main.js"]
