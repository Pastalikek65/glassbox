FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json bun.lock* ./
RUN npm install --ignore-scripts || true
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4318
COPY --from=builder /app/package.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/examples ./examples
RUN mkdir -p /data
EXPOSE 4318
CMD ["node", "dist/cli/index.js", "start", "--host", "0.0.0.0", "--port", "4318", "--db", "/data/glassbox.db"]
